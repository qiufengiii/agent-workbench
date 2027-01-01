#!/usr/bin/env node
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgentBridge } from "./bridge.mjs";
import {
  buildAutoReplyChatsList,
  createPrimaryTitleSyncController,
  resolveEnrichedSessionTitle,
} from "./autoreply-state.mjs";
import { createPluginHost } from "./plugin-host.mjs";
import { WorktreeManager } from "./worktree-manager.mjs";
import {
  CollabChatManager,
  ROLE_TEMPLATES,
  normalizeCollabAutoCompactConfig,
  normalizeCollabRecoveryConfig,
} from "./collab-chat-manager.mjs";
import { DEFAULT_PREVIEW_DOMAIN_SUFFIX, ResourceManager } from "./resource-manager.mjs";
import { BrowserBridge } from "./browser-bridge.mjs";
import { BrowserWatcherManager } from "./browser-watcher.mjs";
import { BrowserQrCoordinator } from "./browser-qr-extractor.mjs";
import { cropQrFromPngBuffer, inspectImageFileForQr, isPngBuffer, MAX_QR_IMAGE_BYTES } from "./qr-detector.mjs";
import {
  BROWSER_PROXY_PREFIX,
  BROWSER_PROXY_ROOT,
  createBrowserProxyHandler,
  resolveBrowserProxyLogicalUrl,
} from "./browser-proxy.mjs";
import { readConversationTranscriptWorkLog } from "./agy-pool.mjs";
import { searchConversations } from "./conversation-search.mjs";
import { MemoryStore, normalizeMemoryConfig } from "./memory-store.mjs";
import { MemoryDistiller } from "./memory-distiller.mjs";
import { VoiceRefiner, normalizeVoiceConfig } from "./voice-refiner.mjs";
import { exportMemoryToAntigravity } from "./memory-exporter.mjs";
import {
  analyzeMemoryHygiene,
  applyMemoryHygieneProposals,
  getLatestActiveBackup,
  listMemoryBackups,
  rollbackMemoryBackup,
} from "./memory-hygiene.mjs";
import { WorkspaceStore, normalizeWorkspaceFolders } from "./workspace-store.mjs";
import { TerminalManager } from "./terminal-manager.mjs";
import { createTerminalWsServer } from "./terminal-ws.mjs";
import { createBrowserStreamWsServer } from "./browser-stream-ws.mjs";
import {
  LockedUseManager,
  normalizeLockedUseConfig,
} from "./locked-use-manager.mjs";
import {
  executeAgentLockedUseAcquire,
  executeAgentLockedUseRelease,
  executeAgentLockedUseStatus,
  handleLockedUseRoute,
} from "./locked-use-routes.mjs";
import { createWebPushManager } from "./web-push-manager.mjs";
import { ensureSocketErrorGuard, writeHttpRejection } from "./ws-codec.mjs";
import {
  stageFile as gitStageFile,
  unstageFile as gitUnstageFile,
  discardFile as gitDiscardFile,
  commitChanges as gitCommitChanges,
  listBranches as gitListBranches,
  checkoutBranch as gitCheckoutBranch,
} from "./git-ops.mjs";
import { AutomationStore } from "./automation-store.mjs";
import { AutomationRunner } from "./automation-runner.mjs";
import { ExtensionsManager } from "./extensions-manager.mjs";
import { exportChatToMarkdown, exportChatToHtml } from "./chat-exporter.mjs";
import { PermissionGuard, PERMISSION_MODES, normalizePermissionMode } from "./permission-guard.mjs";
import { summarizeAskUserQuestion } from "./ask-user-question.mjs";
import { CheckpointManager } from "./checkpoint-manager.mjs";
import {
  DEFAULT_BACKPRESSURE_GRACE_MS,
  DEFAULT_MAX_BACKPRESSURE_BYTES,
  DEFAULT_SOFT_BACKPRESSURE_BYTES,
  SseDeltaBus,
  createSseBackpressureController,
} from "./transport/sse-delta-bus.mjs";
import { AsyncCheckpointScheduler } from "./transport/async-checkpoint.mjs";
import { PerfMetricsCollector } from "./transport/perf-metrics.mjs";
import { SessionPoolManager } from "./runtime/session-pool-manager.mjs";
import {
  applyPluginModelPresets,
  createProviderSessionFactories,
  defaultProviderRegistry,
  detectAvailableProviders,
  expandHomePath,
  normalizeEffort,
  normalizeModelEntry,
  normalizeProvidersConfig,
} from "./provider-adapter.mjs";
import { InboxAggregator } from "./inbox-aggregator.mjs";
import { createUsageLedger, createQuotaCollector } from "./usage/index.mjs";
import { StandardHooksManager, STANDARD_HOOK_EVENTS } from "./hooks/standard-hooks-manager.mjs";
import { DeliveryJournal } from "./runtime/delivery-journal.mjs";
import { LocalMcpSocketServer } from "./mcp/local-mcp-socket.mjs";
import { CursorChangeLog, projectChatListForScope } from "./transport/sync-protocol.mjs";
import { createAdminPerfRoutes } from "./transport/admin-perf-routes.mjs";
import { buildCapabilityMatrix, listProviderCapabilities } from "./runtime/provider-capabilities.mjs";
import { buildComposerCatalog, resolveDynamicContext } from "./composer-context.mjs";
import {
  DEV_ADMIN_PORT,
  RELEASE_ADMIN_PORT,
  loadOrBootstrapConfig,
  resolveRuntimeProfile,
} from "./runtime-profile.mjs";
import {
  RemoteAuthManager,
  buildClearSessionCookie,
  buildSessionCookie,
  extractHostnameFromHostHeader,
  generateInitialPasscode,
  getClientIp,
  getLanAddresses,
  hashPassword,
  hashPasswordAsync,
  isLoopbackHost,
  isNavigationRequest,
  isPublicAuthPath,
  isSecureRequest,
  isTrustedLocalRequest,
  normalizePublicBaseUrl,
  normalizeRemoteAccessConfig,
  sanitizeRedirectNext,
  validateCsrf,
  verifyPasswordAsync,
} from "./remote-auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const UI_DIR = path.join(__dirname, "ui");

export const DEFAULT_ADMIN_HOST = "127.0.0.1";
export const DEFAULT_ADMIN_PORT = RELEASE_ADMIN_PORT;
export const DEFAULT_DEV_ADMIN_PORT = DEV_ADMIN_PORT;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error("Request body too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        const parseErr = new Error(`Invalid JSON body: ${err.message}`);
        parseErr.statusCode = 400;
        reject(parseErr);
      }
    });
    req.on("error", reject);
  });
}

const FALLBACK_PUBLIC_MODELS = [
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", baseId: "gemini-2.5-pro", baseLabel: "Gemini 2.5 Pro", effort: "", provider: "Google" },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", baseId: "gemini-2.5-flash", baseLabel: "Gemini 2.5 Flash", effort: "", provider: "Google" },
  { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", baseId: "claude-sonnet-4-5", baseLabel: "Claude Sonnet 4.5", effort: "", provider: "Anthropic" },
  { id: "claude-opus-4-1", label: "Claude Opus 4.1", baseId: "claude-opus-4-1", baseLabel: "Claude Opus 4.1", effort: "", provider: "Anthropic" },
];

function inferModelCatalogEntry(model, options = {}) {
  const cliProvider = String(model?.cliProvider || options?.cliProvider || "agy").trim().toLowerCase() || "agy";
  const defaultModel = String(options?.defaultModel || "").trim();
  const normalized = normalizeModelEntry(model, { cliProvider, defaultModel });
  if (normalized) return normalized;
  const id = String(model?.id || "").trim();
  const label = String(model?.label || id).trim();
  return {
    id,
    label,
    baseId: id,
    baseLabel: label,
    effort: "",
    defaultEffort: "",
    supportedEfforts: [],
    effortMode: "flag",
    provider: "Other",
    cliProvider,
    contextWindowMax: 200_000,
    isDefault: false,
    description: "",
  };
}

function buildDefaultModelCatalog() {
  const agyProvider = defaultProviderRegistry.get("agy");
  const defaultModel = String(agyProvider?.defaultModel || "").trim();
  const registered = Array.isArray(agyProvider?.models) ? agyProvider.models : [];
  if (registered.length > 0) {
    return registered
      .filter((m) => m && String(m.id || "").trim())
      .map((m) => inferModelCatalogEntry(m, { cliProvider: "agy", defaultModel }));
  }
  return FALLBACK_PUBLIC_MODELS.map((m) =>
    inferModelCatalogEntry(m, { cliProvider: "agy", defaultModel: defaultModel || FALLBACK_PUBLIC_MODELS[0].id }),
  );
}

export function parseAgyModelsOutput(stdout) {
  const agyProvider = defaultProviderRegistry.get("agy");
  const defaultModel = String(agyProvider?.defaultModel || "").trim();
  const clean = String(stdout || "")
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\r/g, "\n");
  const models = [];
  const seen = new Set();
  for (const rawLine of clean.split("\n")) {
    const line = rawLine.trim();
    if (!line || /Fetching available models/i.test(line)) continue;
    const m = line.match(/^([a-z0-9][a-z0-9._-]{2,})(?:\t+|\s{2,})(.+)$/i);
    if (!m) continue;
    const id = m[1].trim();
    const label = m[2].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(inferModelCatalogEntry({ id, label }, { cliProvider: "agy", defaultModel }));
  }
  return models.length ? models : buildDefaultModelCatalog();
}

function guessMimeFromExt(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const map = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/mp4",
    ".ogv": "video/ogg",
    ".avi": "video/x-msvideo",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".pdf": "application/pdf",
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".cjs": "application/javascript; charset=utf-8",
    ".ts": "text/typescript; charset=utf-8",
    ".tsx": "text/typescript; charset=utf-8",
    ".jsx": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".jsonl": "application/x-ndjson; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".mdx": "text/markdown; charset=utf-8",
    ".markdown": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
  };
  return map[ext] || "application/octet-stream";
}

const gzipAsync = promisify(zlib.gzip);
const brotliCompressAsync = promisify(zlib.brotliCompress);
const gunzipAsync = promisify(zlib.gunzip);
const inflateAsync = promisify(zlib.inflate);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);

const COMPRESS_MIN_BYTES = 1024;
const STATIC_COMPRESS_MIN_BYTES = 512;
const STATIC_CACHE_MAX_ENTRIES = 96;
const PROXY_SCRIPT_CACHE_MAX = 32;
const SSE_SOFT_BACKPRESSURE_BYTES = DEFAULT_SOFT_BACKPRESSURE_BYTES;
const SSE_MAX_BACKPRESSURE_BYTES = DEFAULT_MAX_BACKPRESSURE_BYTES;
const SSE_BACKPRESSURE_GRACE_MS = DEFAULT_BACKPRESSURE_GRACE_MS;
const STATUS_BROADCAST_MIN_INTERVAL_MS = 500;
const SSE_DROPPABLE_EVENTS = new Set(["status", "log", "browser_telemetry"]);
const COMPRESSIBLE_MIME_RE = /^(?:text\/|application\/(?:javascript|json|manifest\+json|xml)|image\/svg\+xml)/i;

function negotiateEncoding(req) {
  const raw = String(req?.headers?.["accept-encoding"] || "").toLowerCase();
  if (!raw) return "";
  // Honor explicit quality=0 rejection (e.g. "gzip;q=0")
  if (/\bbr\b(?![^,]*;\s*q=0(?:\.0+)?(?:\s*,|\s*$))/.test(raw)) return "br";
  if (/\bgzip\b(?![^,]*;\s*q=0(?:\.0+)?(?:\s*,|\s*$))/.test(raw)) return "gzip";
  return "";
}

function matchesIfNoneMatch(req, etag) {
  if (!req || !etag) return false;
  const inm = String(req.headers?.["if-none-match"] || "").trim();
  if (!inm) return false;
  if (inm === "*") return true;
  const target = etag.replace(/^W\//, "");
  for (const part of inm.split(",")) {
    const clean = part.trim().replace(/^W\//, "");
    if (clean === target) return true;
  }
  return false;
}

function makeWeakEtag(size, mtimeMs) {
  return `W/"${Number(size || 0).toString(16)}-${Math.floor(Number(mtimeMs || 0)).toString(16)}"`;
}

function compressBufferSyncFast(buf, encoding) {
  if (encoding === "br") {
    return zlib.brotliCompressSync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
    });
  }
  if (encoding === "gzip") {
    return zlib.gzipSync(buf, { level: 4 });
  }
  return buf;
}

async function compressBufferAsync(buf, encoding, quality = 5) {
  if (encoding === "br") {
    return brotliCompressAsync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality },
    });
  }
  if (encoding === "gzip") {
    return gzipAsync(buf, { level: quality });
  }
  return buf;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const bodyStr = JSON.stringify(payload);
  const rawBuf = Buffer.from(bodyStr, "utf8");
  const req = res._req;
  const enc = rawBuf.length >= COMPRESS_MIN_BYTES ? negotiateEncoding(req) : "";

  const baseHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  };
  if (rawBuf.length >= COMPRESS_MIN_BYTES) {
    baseHeaders.Vary = baseHeaders.Vary ? `${baseHeaders.Vary}, Accept-Encoding` : "Accept-Encoding";
  }

  if (enc) {
    // Async compress only very large responses (>256KB) to avoid blocking the event loop
    if (rawBuf.length > 256 * 1024) {
      compressBufferAsync(rawBuf, enc, 4)
        .then((compressed) => {
          if (res.writableEnded || res.destroyed) return;
          if (compressed.length < rawBuf.length) {
            res.writeHead(statusCode, {
              ...baseHeaders,
              "Content-Encoding": enc,
              "Content-Length": compressed.length,
            });
            res.end(compressed);
          } else {
            res.writeHead(statusCode, { ...baseHeaders, "Content-Length": rawBuf.length });
            res.end(rawBuf);
          }
        })
        .catch(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(statusCode, { ...baseHeaders, "Content-Length": rawBuf.length });
          res.end(rawBuf);
        });
      return;
    }
    try {
      const compressed = compressBufferSyncFast(rawBuf, enc);
      if (compressed.length < rawBuf.length) {
        res.writeHead(statusCode, {
          ...baseHeaders,
          "Content-Encoding": enc,
          "Content-Length": compressed.length,
        });
        res.end(compressed);
        return;
      }
    } catch {
      // Fallback to uncompressed
    }
  }

  res.writeHead(statusCode, {
    ...baseHeaders,
    "Content-Length": rawBuf.length,
  });
  res.end(rawBuf);
}

function sendCachedJsonEntry(req, res, statusCode, entry, extraHeaders = {}) {
  if (entry.etag && matchesIfNoneMatch(req, entry.etag)) {
    res.writeHead(304, {
      ETag: entry.etag,
      "Cache-Control": "no-cache",
      Vary: "Accept-Encoding",
      ...extraHeaders,
    });
    res.end();
    return;
  }

  const rawBuf = entry.rawBuf;
  const enc = rawBuf.length >= COMPRESS_MIN_BYTES ? negotiateEncoding(req) : "";
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-cache",
    ...(entry.etag ? { ETag: entry.etag } : {}),
    Vary: "Accept-Encoding",
    ...extraHeaders,
  };

  if (enc === "br") {
    if (entry.brBuf === undefined) {
      try {
        const comp = compressBufferSyncFast(rawBuf, "br");
        entry.brBuf = comp.length < rawBuf.length ? comp : null;
      } catch {
        entry.brBuf = null;
      }
    }
    if (entry.brBuf) {
      res.writeHead(statusCode, {
        ...headers,
        "Content-Encoding": "br",
        "Content-Length": entry.brBuf.length,
      });
      res.end(entry.brBuf);
      return;
    }
  } else if (enc === "gzip") {
    if (entry.gzBuf === undefined) {
      try {
        const comp = compressBufferSyncFast(rawBuf, "gzip");
        entry.gzBuf = comp.length < rawBuf.length ? comp : null;
      } catch {
        entry.gzBuf = null;
      }
    }
    if (entry.gzBuf) {
      res.writeHead(statusCode, {
        ...headers,
        "Content-Encoding": "gzip",
        "Content-Length": entry.gzBuf.length,
      });
      res.end(entry.gzBuf);
      return;
    }
  }

  res.writeHead(statusCode, {
    ...headers,
    "Content-Length": rawBuf.length,
  });
  res.end(rawBuf);
}

async function serveFileWithRange(req, res, filePath, { mimeType = "", cacheControl = "private, max-age=60" } = {}) {
  if (!filePath) {
    return sendJson(res, 404, { ok: false, error: "File not found" });
  }
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return sendJson(res, 404, { ok: false, error: "File not found" });
  }
  if (stat.isDirectory()) {
    return sendJson(res, 400, { ok: false, error: "Target path is a directory", code: "EISDIR", isDirectory: true });
  }
  if (!stat.isFile()) {
    return sendJson(res, 400, { ok: false, error: "Target path is not a regular file" });
  }
  const total = stat.size;
  const contentType = mimeType || guessMimeFromExt(filePath);
  const etag = makeWeakEtag(total, stat.mtimeMs);
  const lastModified = new Date(stat.mtimeMs).toUTCString();
  const rangeHeader = String(req.headers.range || "").trim();

  if (!rangeHeader && matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, {
      ETag: etag,
      "Last-Modified": lastModified,
      "Cache-Control": cacheControl,
    });
    res.end();
    return;
  }

  if (rangeHeader && total > 0) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
    if (!match || (match[1] === "" && match[2] === "")) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    let start;
    let end;
    if (match[1] === "") {
      const suffix = Number(match[2]);
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(match[1]);
      end = match[2] !== "" ? Math.min(total - 1, Number(match[2])) : total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      ETag: etag,
      "Last-Modified": lastModified,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on("error", () => {
      try { res.end(); } catch {}
    });
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    "Accept-Ranges": "bytes",
    "Content-Length": total,
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    ETag: etag,
    "Last-Modified": lastModified,
  });
  if (req.method === "HEAD" || total === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on("error", () => {
    try { res.end(); } catch {}
  });
  stream.pipe(res);
}

function buildPreviewInspectorScript(proxyPrefix, targetBaseUrl) {
  const safePrefix = JSON.stringify(String(proxyPrefix || "")).replace(/<\//g, "<\\/");
  const safeBase = JSON.stringify(String(targetBaseUrl || "")).replace(/<\//g, "<\\/");
  return `<script data-wb-inspector="1">
(function () {
  if (window.__WB_PREVIEW_INSPECTOR_INSTALLED__) return;
  window.__WB_PREVIEW_INSPECTOR_INSTALLED__ = true;
  var PROXY_PREFIX = ${safePrefix};
  var TARGET_BASE = ${safeBase};
  var inspectEnabled = false;
  var hoveredEl = null;
  var frozenEl = null;
  var prevCursor = "";
  var host = null;
  var shadow = null;
  var boxEl = null;
  var tagEl = null;
  var popEl = null;
  var popBadgeEl = null;
  var popDimsEl = null;
  var popSelEl = null;
  var popInputEl = null;

  function cssEscape(str) {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(str);
    return String(str || "").replace(/([^a-zA-Z0-9_-])/g, "\\\\$1");
  }

  function resolveRealPageUrl() {
    try {
      var p = location.pathname || "/";
      if (PROXY_PREFIX && p.indexOf(PROXY_PREFIX) === 0) {
        var rest = p.slice(PROXY_PREFIX.length) || "/";
        if (rest.charAt(0) !== "/") rest = "/" + rest;
        return TARGET_BASE + rest + (location.search || "") + (location.hash || "");
      }
    } catch (_) {}
    return location.href;
  }

  function classListOf(el) {
    if (!el || typeof el.className !== "string") return [];
    return el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3);
  }

  function buildShortLabel(el) {
    var tag = (el.tagName || "div").toLowerCase();
    var idPart = el.id ? "#" + el.id : "";
    var cls = classListOf(el).slice(0, 2).map(function (c) { return "." + c; }).join("");
    return tag + idPart + cls;
  }

  function buildCssSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) {
      var idSel = "#" + cssEscape(el.id);
      try {
        if (document.querySelectorAll(idSel).length === 1) return idSel;
      } catch (_) {}
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 6) {
      var tag = (cur.tagName || "").toLowerCase();
      var seg = tag;
      if (cur.id) {
        seg += "#" + cssEscape(cur.id);
        parts.unshift(seg);
        break;
      }
      var cls = classListOf(cur).slice(0, 2);
      if (cls.length) {
        seg += cls.map(function (c) { return "." + cssEscape(c); }).join("");
      }
      if (cur.parentElement) {
        var sibs = Array.prototype.filter.call(cur.parentElement.children, function (c) {
          return c.tagName === cur.tagName;
        });
        if (sibs.length > 1) {
          seg += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(seg);
      var candidate = parts.join(" > ");
      try {
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      } catch (_) {}
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(" > ");
  }

  function buildDomPath(el) {
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 12) {
      var tag = (cur.tagName || "").toLowerCase();
      var seg = tag;
      if (cur.id) seg += "#" + cur.id;
      else {
        var cls = classListOf(cur).slice(0, 2);
        if (cls.length) seg += "." + cls.join(".");
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(" > ");
  }

  function ensureOverlay() {
    if (host) return;
    host = document.createElement("div");
    host.setAttribute("data-wb-inspector-host", "1");
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML =
      '<style>' +
      '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif;}' +
      '.wb-box{position:fixed;display:none;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,0.14);border-radius:3px;transition:all 40ms ease-out;}' +
      '.wb-tag{position:fixed;display:none;pointer-events:none;background:#111827;color:#f9fafb;font-size:11px;line-height:1.3;padding:2px 7px;border-radius:4px;white-space:nowrap;max-width:340px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 4px 12px rgba(0,0,0,0.3);border:1px solid rgba(255,255,255,0.12);}' +
      '.wb-pop{position:fixed;display:none;pointer-events:auto;width:320px;max-width:calc(100vw - 16px);background:#14171f;color:#f3f4f6;border:1px solid rgba(148,163,184,0.28);border-radius:10px;padding:10px 12px;box-shadow:0 14px 36px rgba(0,0,0,0.45);}' +
      '.wb-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;}' +
      '.wb-pop-badge{font-size:11px;font-weight:600;color:#93c5fd;background:rgba(59,130,246,0.18);padding:2px 6px;border-radius:4px;max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}' +
      '.wb-pop-dims{font-size:11px;color:#9ca3af;font-variant-numeric:tabular-nums;flex-shrink:0;}' +
      '.wb-pop-sel{font-size:11px;color:#9ca3af;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:8px;}' +
      '.wb-pop-input{width:100%;resize:none;min-height:54px;background:#0b0e14;color:#f9fafb;border:1px solid rgba(148,163,184,0.28);border-radius:7px;padding:7px 9px;font-size:12px;line-height:1.45;outline:none;}' +
      '.wb-pop-input:focus{border-color:#3b82f6;box-shadow:0 0 0 2px rgba(59,130,246,0.22);}' +
      '.wb-pop-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:8px;}' +
      '.wb-btn{border:none;border-radius:6px;padding:5px 11px;font-size:12px;font-weight:500;cursor:pointer;line-height:1.3;}' +
      '.wb-btn-cancel{background:rgba(148,163,184,0.14);color:#d1d5db;}' +
      '.wb-btn-cancel:hover{background:rgba(148,163,184,0.24);}' +
      '.wb-btn-primary{background:#2563eb;color:#ffffff;}' +
      '.wb-btn-primary:hover{background:#1d4ed8;}' +
      '</style>' +
      '<div class="wb-box"></div>' +
      '<div class="wb-tag"></div>' +
      '<div class="wb-pop">' +
      '  <div class="wb-pop-head"><span class="wb-pop-badge"></span><span class="wb-pop-dims"></span></div>' +
      '  <div class="wb-pop-sel"></div>' +
      '  <textarea class="wb-pop-input" rows="2" placeholder="补充修改意见（可选）..."></textarea>' +
      '  <div class="wb-pop-actions">' +
      '    <button type="button" class="wb-btn wb-btn-cancel">取消</button>' +
      '    <button type="button" class="wb-btn wb-btn-primary">加入对话框</button>' +
      '  </div>' +
      '</div>';
    boxEl = shadow.querySelector(".wb-box");
    tagEl = shadow.querySelector(".wb-tag");
    popEl = shadow.querySelector(".wb-pop");
    popBadgeEl = shadow.querySelector(".wb-pop-badge");
    popDimsEl = shadow.querySelector(".wb-pop-dims");
    popSelEl = shadow.querySelector(".wb-pop-sel");
    popInputEl = shadow.querySelector(".wb-pop-input");

    shadow.querySelector(".wb-btn-cancel").addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      closePopover();
    });
    shadow.querySelector(".wb-btn-primary").addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      submitSelection();
    });
    popInputEl.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closePopover();
      } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        submitSelection();
      }
    });
    (document.documentElement || document.body).appendChild(host);
  }

  function isFromHost(e) {
    if (!host) return false;
    if (e.target === host) return true;
    if (typeof e.composedPath === "function") {
      return e.composedPath().indexOf(host) >= 0;
    }
    return false;
  }

  function updateHighlight(el) {
    if (!el || !boxEl || !tagEl) return;
    var r = el.getBoundingClientRect();
    boxEl.style.display = "block";
    boxEl.style.left = Math.max(0, r.left) + "px";
    boxEl.style.top = Math.max(0, r.top) + "px";
    boxEl.style.width = Math.max(2, r.width) + "px";
    boxEl.style.height = Math.max(2, r.height) + "px";

    var label = buildShortLabel(el) + " · " + Math.round(r.width) + "×" + Math.round(r.height);
    tagEl.textContent = label;
    tagEl.style.display = "block";
    var tagTop = r.top >= 26 ? r.top - 24 : Math.min(window.innerHeight - 24, r.bottom + 4);
    var tagLeft = Math.max(6, Math.min(window.innerWidth - 260, r.left));
    tagEl.style.top = tagTop + "px";
    tagEl.style.left = tagLeft + "px";
  }

  function hideHighlight() {
    if (boxEl) boxEl.style.display = "none";
    if (tagEl) tagEl.style.display = "none";
  }

  function openPopover(el) {
    frozenEl = el;
    updateHighlight(el);
    var r = el.getBoundingClientRect();
    var sel = buildCssSelector(el);
    popBadgeEl.textContent = "<" + (el.tagName || "div").toLowerCase() + ">";
    popDimsEl.textContent = Math.round(r.width) + "×" + Math.round(r.height);
    popSelEl.textContent = sel;
    popSelEl.title = sel;
    popInputEl.value = "";
    popEl.style.display = "block";

    var popW = Math.min(320, window.innerWidth - 16);
    var popH = popEl.offsetHeight || 156;
    var left = r.left;
    if (left + popW > window.innerWidth - 8) left = window.innerWidth - popW - 8;
    if (left < 8) left = 8;
    var top = r.bottom + 10;
    if (top + popH > window.innerHeight - 8) {
      top = r.top - popH - 10;
    }
    if (top < 8) top = Math.max(8, Math.min(window.innerHeight - popH - 8, 12));
    popEl.style.left = Math.round(left) + "px";
    popEl.style.top = Math.round(top) + "px";
    setTimeout(function () {
      try { popInputEl.focus(); } catch (_) {}
    }, 0);
  }

  function closePopover() {
    frozenEl = null;
    if (popEl) popEl.style.display = "none";
    if (!inspectEnabled) hideHighlight();
  }

  function submitSelection() {
    var el = frozenEl;
    if (!el) return;
    var r = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var note = String(popInputEl.value || "").trim();
    var payload = {
      pageUrl: resolveRealPageUrl(),
      pageTitle: document.title || "",
      selector: buildCssSelector(el),
      domPath: buildDomPath(el),
      tagName: (el.tagName || "").toLowerCase(),
      id: el.id || "",
      className: typeof el.className === "string" ? el.className.trim() : "",
      textSnippet: (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 300),
      outerHTMLSnippet: (el.outerHTML || "").slice(0, 1200),
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
      computedStyles: {
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        display: cs.display,
        padding: cs.padding,
        borderRadius: cs.borderRadius,
      },
      userNote: note,
    };
    setInspectEnabled(false);
    try {
      window.parent.postMessage({ type: "workbench-element-picked", element: payload }, window.location.origin);
      window.parent.postMessage({ type: "workbench-inspect-mode-changed", enabled: false }, window.location.origin);
    } catch (_) {}
  }

  function isIgnoredInspectorTarget(el) {
    if (!el || el === host) return true;
    if (el.id === "__wb_agent_cursor_host__") return true;
    if (el.closest && el.closest("#__wb_agent_cursor_host__, [data-wb-agent-cursor]")) return true;
    return false;
  }

  function onMouseMove(e) {
    if (!inspectEnabled || frozenEl || isFromHost(e)) return;
    var target = document.elementFromPoint(e.clientX, e.clientY);
    if (isIgnoredInspectorTarget(target) || target === document.documentElement || target === document.body) return;
    hoveredEl = target;
    updateHighlight(target);
  }

  function onPointerBlock(e) {
    if (!inspectEnabled || isFromHost(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onClick(e) {
    if (!inspectEnabled || isFromHost(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    var target = document.elementFromPoint(e.clientX, e.clientY);
    if (isIgnoredInspectorTarget(target)) return;
    openPopover(target);
  }

  function onKeyDown(e) {
    if (!inspectEnabled) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (frozenEl) {
        closePopover();
      } else {
        setInspectEnabled(false);
        try {
          window.parent.postMessage({ type: "workbench-inspect-mode-changed", enabled: false }, window.location.origin);
        } catch (_) {}
      }
    }
  }

  function onScrollOrResize() {
    if (!inspectEnabled) return;
    var el = frozenEl || hoveredEl;
    if (el && document.contains(el)) updateHighlight(el);
  }

  function setInspectEnabled(next) {
    var val = Boolean(next);
    if (val === inspectEnabled) return;
    inspectEnabled = val;
    if (val) {
      ensureOverlay();
      prevCursor = document.documentElement.style.cursor || "";
      document.documentElement.style.cursor = "crosshair";
      document.addEventListener("mousemove", onMouseMove, true);
      document.addEventListener("mousedown", onPointerBlock, true);
      document.addEventListener("pointerdown", onPointerBlock, true);
      document.addEventListener("click", onClick, true);
      document.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("scroll", onScrollOrResize, true);
      window.addEventListener("resize", onScrollOrResize, true);
    } else {
      document.documentElement.style.cursor = prevCursor;
      document.removeEventListener("mousemove", onMouseMove, true);
      document.removeEventListener("mousedown", onPointerBlock, true);
      document.removeEventListener("pointerdown", onPointerBlock, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize, true);
      frozenEl = null;
      hoveredEl = null;
      if (popEl) popEl.style.display = "none";
      hideHighlight();
    }
  }

  window.addEventListener("message", function (ev) {
    if (!ev || ev.source !== window.parent || ev.origin !== window.location.origin || !ev.data || typeof ev.data !== "object") return;
    if (ev.data.type === "workbench-inspect-mode") {
      setInspectEnabled(Boolean(ev.data.enabled));
    }
  });
})();
</script>`;
}

function buildPreviewTelemetryAndCmdScript(proxyPrefix, targetBaseUrl) {
  const safePrefix = JSON.stringify(String(proxyPrefix || "")).replace(/<\//g, "<\\/");
  const safeBase = JSON.stringify(String(targetBaseUrl || "")).replace(/<\//g, "<\\/");
  return `<script data-wb-telemetry="1">
(function () {
  if (window.__WB_PROXY_TELEMETRY_INSTALLED__) return;
  window.__WB_PROXY_TELEMETRY_INSTALLED__ = true;
  var PROXY_PREFIX = ${safePrefix};
  var TARGET_BASE = ${safeBase};

  function resolveRealUrl(raw) {
    try {
      var u = new URL(String(raw || ""), location.href);
      var p = u.pathname || "/";
      if (PROXY_PREFIX && u.origin === location.origin && p.indexOf(PROXY_PREFIX) === 0) {
        var rest = p.slice(PROXY_PREFIX.length) || "/";
        if (rest.charAt(0) !== "/") rest = "/" + rest;
        return TARGET_BASE + rest + (u.search || "") + (u.hash || "");
      }
      return u.href;
    } catch (_) {
      return String(raw || "");
    }
  }

  function resolveRealPageUrl() {
    return resolveRealUrl(location.href);
  }

  function safeStringify(val, maxLen) {
    var limit = maxLen || 2048;
    if (val === undefined) return "undefined";
    if (val === null) return "null";
    if (typeof val === "string") return val.length > limit ? val.slice(0, limit) + "..." : val;
    if (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint") return String(val);
    if (val instanceof Error) {
      var msg = (val.name || "Error") + ": " + (val.message || "");
      return msg.length > limit ? msg.slice(0, limit) + "..." : msg;
    }
    if (typeof Element !== "undefined" && val instanceof Element) {
      var t = (val.tagName || "el").toLowerCase();
      var i = val.id ? "#" + val.id : "";
      var c = typeof val.className === "string" && val.className.trim()
        ? "." + val.className.trim().split(/\\s+/).slice(0, 2).join(".")
        : "";
      return "<" + t + i + c + ">";
    }
    try {
      var seen = typeof WeakSet !== "undefined" ? new WeakSet() : null;
      var out = JSON.stringify(val, function (k, v) {
        if (typeof v === "bigint") return String(v);
        if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
        if (typeof Element !== "undefined" && v instanceof Element) return "<" + v.tagName.toLowerCase() + ">";
        if (v && typeof v === "object" && seen) {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      });
      if (!out) return String(val);
      return out.length > limit ? out.slice(0, limit) + "..." : out;
    } catch (_) {
      try { return String(val).slice(0, limit); } catch (__) { return "[Unserializable]"; }
    }
  }

  var queue = [];
  var flushTimer = null;
  var recentFailedResources = Object.create(null);

  function markResourceFailed(url, ts) {
    if (!url) return;
    recentFailedResources[url] = ts;
    var keys = Object.keys(recentFailedResources);
    if (keys.length > 100) {
      for (var k = 0; k < keys.length; k++) {
        if (ts - recentFailedResources[keys[k]] > 2000) delete recentFailedResources[keys[k]];
      }
    }
  }

  function consumeRecentResourceFailure(url, ts) {
    if (!url) return false;
    var prev = recentFailedResources[url];
    if (!prev) return false;
    delete recentFailedResources[url];
    return ts - prev <= 1500;
  }

  function flushTelemetry() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!queue.length) return;
    var batch = queue.splice(0, queue.length);
    try {
      window.parent.postMessage({ type: "workbench-browser-telemetry", events: batch }, window.location.origin);
    } catch (_) {}
  }

  function pushTelemetry(ev, urgent) {
    try {
      queue.push(ev);
      if (queue.length > 200) queue.splice(0, queue.length - 200);
      if (urgent || queue.length >= 20) {
        flushTelemetry();
      } else if (!flushTimer) {
        flushTimer = setTimeout(flushTelemetry, 250);
      }
    } catch (_) {}
  }

  // 1. Hook console methods
  try {
    ["log", "info", "warn", "error", "debug"].forEach(function (level) {
      var orig = console[level];
      if (typeof orig !== "function") return;
      console[level] = function () {
        var args = Array.prototype.slice.call(arguments);
        try {
          var parts = args.map(function (a) { return safeStringify(a, 1024); });
          var errArg = args.find(function (a) { return a instanceof Error && a.stack; });
          var text = parts.join(" ").slice(0, 2048);
          pushTelemetry({
            category: "console",
            level: level,
            text: text,
            argsPreview: text,
            source: "",
            stack: errArg ? String(errArg.stack).slice(0, 2000) : "",
            pageUrl: resolveRealPageUrl(),
            ts: Date.now(),
          }, level === "error");
        } catch (_) {}
        return orig.apply(this, args);
      };
    });
  } catch (_) {}

  // 2. Capture uncaught JS errors & resource load errors
  try {
    window.addEventListener("error", function (e) {
      try {
        var target = e && e.target;
        if (target && target !== window && target.tagName) {
          var tag = String(target.tagName || "").toLowerCase();
          var resUrl = resolveRealUrl(target.src || target.href || "");
          if (resUrl) {
            var errNow = Date.now();
            var mergedQueued = false;
            for (var qi = queue.length - 1; qi >= 0; qi--) {
              var qev = queue[qi];
              if (qev && qev.category === "network" && qev.kind === "resource" && qev.url === resUrl && Math.abs(errNow - (qev.ts || 0)) <= 1500) {
                var qStatus = Number(qev.status || 0);
                if (!qev.failed && qStatus > 0 && qStatus < 400) continue;
                qev.ok = false;
                qev.failed = true;
                if (!qev.error) qev.error = "Resource failed to load";
                if (!qev.initiatorType || qev.initiatorType === "other" || qev.initiatorType === "resource") qev.initiatorType = tag;
                mergedQueued = true;
                break;
              }
            }
            if (!mergedQueued) {
              markResourceFailed(resUrl, errNow);
            }
            pushTelemetry({
              category: "console",
              level: "error",
              text: "Resource failed to load (<" + tag + ">): " + resUrl,
              source: resUrl,
              stack: "",
              pageUrl: resolveRealPageUrl(),
              ts: errNow,
            }, true);
            if (!mergedQueued) {
              pushTelemetry({
                category: "network",
                kind: "resource",
                method: "GET",
                url: resUrl,
                status: 0,
                statusText: "",
                ok: false,
                failed: true,
                durationMs: 0,
                transferSize: 0,
                initiatorType: tag,
                error: "Resource failed to load",
                pageUrl: resolveRealPageUrl(),
                ts: errNow,
              }, true);
            }
            return;
          }
        }
        var src = e.filename ? e.filename + ":" + (e.lineno || 0) + ":" + (e.colno || 0) : "";
        var stack = e.error && e.error.stack ? String(e.error.stack).slice(0, 2000) : "";
        pushTelemetry({
          category: "console",
          level: "error",
          text: String(e.message || "Uncaught Error").slice(0, 2048),
          source: src,
          stack: stack,
          pageUrl: resolveRealPageUrl(),
          ts: Date.now(),
        }, true);
      } catch (_) {}
    }, true);
  } catch (_) {}

  // 3. Capture unhandledrejection
  try {
    window.addEventListener("unhandledrejection", function (e) {
      try {
        var reason = e ? e.reason : "";
        var stack = reason && reason.stack ? String(reason.stack).slice(0, 2000) : "";
        pushTelemetry({
          category: "console",
          level: "error",
          text: "Unhandled Promise Rejection: " + safeStringify(reason, 1800),
          source: "",
          stack: stack,
          pageUrl: resolveRealPageUrl(),
          ts: Date.now(),
        }, true);
      } catch (_) {}
    });
  } catch (_) {}

  function isTextLikeContentType(ct) {
    var s = String(ct || "").toLowerCase();
    if (s.indexOf("event-stream") >= 0) return false;
    return s.indexOf("json") >= 0 || s.indexOf("text/") >= 0 || s.indexOf("xml") >= 0 || s.indexOf("javascript") >= 0 || s.indexOf("html") >= 0;
  }

  // 4. Hook window.fetch
  try {
    if (typeof window.fetch === "function") {
      var origFetch = window.fetch.bind(window);
      window.fetch = function (input, init) {
        var started = Date.now();
        var method = "GET";
        var rawUrl = "";
        var reqBodyPreview = "";
        try {
          if (typeof input === "string") rawUrl = input;
          else if (input && typeof input.url === "string") rawUrl = input.url;
          if (init && init.method) method = String(init.method).toUpperCase();
          else if (input && input.method) method = String(input.method).toUpperCase();
          if (init && typeof init.body === "string") reqBodyPreview = init.body.slice(0, 2048);
        } catch (_) {}
        var url = resolveRealUrl(rawUrl);
        return origFetch(input, init).then(function (res) {
          var durationMs = Math.max(0, Date.now() - started);
          var status = Number(res.status || 0);
          var ok = Boolean(res.ok);
          var ct = "";
          var cl = 0;
          try {
            ct = res.headers && res.headers.get ? (res.headers.get("content-type") || "") : "";
            cl = Number((res.headers && res.headers.get ? res.headers.get("content-length") : 0) || 0);
          } catch (_) {}
          var emitFetch = function (respPreview) {
            pushTelemetry({
              category: "network",
              kind: "fetch",
              method: method,
              url: url,
              status: status,
              statusText: String(res.statusText || ""),
              ok: ok,
              failed: !ok,
              durationMs: durationMs,
              transferSize: cl || 0,
              initiatorType: "fetch",
              requestBodyPreview: reqBodyPreview,
              responseBodyPreview: respPreview || "",
              error: ok ? "" : "HTTP " + status,
              pageUrl: resolveRealPageUrl(),
              ts: Date.now(),
            }, !ok);
          };
          if (isTextLikeContentType(ct) && (!cl || cl <= 65536) && typeof res.clone === "function") {
            try {
              res.clone().text().then(function (txt) {
                emitFetch(String(txt || "").slice(0, 4096));
              }).catch(function () {
                emitFetch("");
              });
            } catch (_) {
              emitFetch("");
            }
          } else {
            emitFetch("");
          }
          return res;
        }, function (err) {
          pushTelemetry({
            category: "network",
            kind: "fetch",
            method: method,
            url: url,
            status: 0,
            statusText: "",
            ok: false,
            failed: true,
            durationMs: Math.max(0, Date.now() - started),
            transferSize: 0,
            initiatorType: "fetch",
            requestBodyPreview: reqBodyPreview,
            responseBodyPreview: "",
            error: safeStringify(err, 512),
            pageUrl: resolveRealPageUrl(),
            ts: Date.now(),
          }, true);
          throw err;
        });
      };
    }
  } catch (_) {}

  // 5. Hook XMLHttpRequest
  try {
    if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype) {
      var origOpen = XMLHttpRequest.prototype.open;
      var origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        try {
          this.__wbXhr = { method: String(method || "GET").toUpperCase(), url: resolveRealUrl(url), started: 0, reqBody: "" };
        } catch (_) {}
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function (body) {
        var meta = this.__wbXhr;
        if (meta) {
          meta.started = Date.now();
          if (typeof body === "string") meta.reqBody = body.slice(0, 2048);
          var xhr = this;
          var done = false;
          var report = function (errMsg) {
            if (done) return;
            done = true;
            try {
              var st = Number(xhr.status || 0);
              var ok = st >= 200 && st < 400 && !errMsg;
              var respText = "";
              if (!xhr.responseType || xhr.responseType === "text") {
                try { respText = String(xhr.responseText || "").slice(0, 4096); } catch (_) {}
              }
              pushTelemetry({
                category: "network",
                kind: "xhr",
                method: meta.method,
                url: meta.url,
                status: st,
                statusText: String(xhr.statusText || ""),
                ok: ok,
                failed: !ok,
                durationMs: Math.max(0, Date.now() - (meta.started || Date.now())),
                transferSize: respText.length,
                initiatorType: "xmlhttprequest",
                requestBodyPreview: meta.reqBody,
                responseBodyPreview: respText,
                error: errMsg || (ok ? "" : "HTTP " + st),
                pageUrl: resolveRealPageUrl(),
                ts: Date.now(),
              }, !ok);
            } catch (_) {}
          };
          xhr.addEventListener("loadend", function () { report(""); });
          xhr.addEventListener("error", function () { report("XHR network error"); });
          xhr.addEventListener("timeout", function () { report("XHR timeout"); });
        }
        return origSend.apply(this, arguments);
      };
    }
  } catch (_) {}

  // 6. PerformanceObserver for resource loads
  try {
    if (typeof PerformanceObserver !== "undefined") {
      var po = new PerformanceObserver(function (list) {
        try {
          var entries = list.getEntries ? list.getEntries() : [];
          for (var i = 0; i < entries.length; i++) {
            var ent = entries[i];
            if (!ent) continue;
            var initType = String(ent.initiatorType || "").toLowerCase();
            if (initType === "fetch" || initType === "xmlhttprequest") continue;
            var resUrl = resolveRealUrl(ent.name || "");
            var st = Number(ent.responseStatus || 0);
            var failed = st >= 400;
            var nowTs = Date.now();
            if (st === 0 && consumeRecentResourceFailure(resUrl, nowTs)) continue;
            if (failed && resUrl && recentFailedResources[resUrl]) delete recentFailedResources[resUrl];
            pushTelemetry({
              category: "network",
              kind: "resource",
              method: "GET",
              url: resUrl,
              status: st,
              statusText: "",
              ok: !failed,
              failed: failed,
              durationMs: Math.round(Number(ent.duration || 0)),
              transferSize: Number(ent.transferSize || 0),
              initiatorType: initType || "resource",
              error: failed ? "HTTP " + st : "",
              pageUrl: resolveRealPageUrl(),
              ts: nowTs,
            }, failed);
          }
        } catch (_) {}
      });
      po.observe({ type: "resource", buffered: true });
    }
  } catch (_) {}

  // 7. Interactive Agent Command Executor (workbench-browser-cmd)
  function cssEsc(s) {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(s);
    return String(s || "").replace(/([^a-zA-Z0-9_-])/g, "\\\\$1");
  }

  function uniqueSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) {
      var idSel = "#" + cssEsc(el.id);
      try { if (document.querySelectorAll(idSel).length === 1) return idSel; } catch (_) {}
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 6) {
      var tag = (cur.tagName || "").toLowerCase();
      var seg = tag;
      if (cur.id) {
        seg += "#" + cssEsc(cur.id);
        parts.unshift(seg);
        break;
      }
      if (cur.getAttribute && cur.getAttribute("data-testid")) {
        seg += '[data-testid="' + cssEsc(cur.getAttribute("data-testid")) + '"]';
      } else if (typeof cur.className === "string" && cur.className.trim()) {
        var cls = cur.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2);
        if (cls.length) seg += cls.map(function (c) { return "." + cssEsc(c); }).join("");
      }
      if (cur.parentElement) {
        var sibs = Array.prototype.filter.call(cur.parentElement.children, function (c) { return c.tagName === cur.tagName; });
        if (sibs.length > 1) seg += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
      }
      parts.unshift(seg);
      var cand = parts.join(" > ");
      try { if (document.querySelectorAll(cand).length === 1) return cand; } catch (_) {}
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(" > ");
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var cs = window.getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  }

  function isInternalOverlay(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === "__wb_agent_cursor_host__") return true;
    if (el.closest && el.closest("#__wb_agent_cursor_host__, [data-wb-agent-cursor], [data-wb-inspector-host]")) return true;
    return false;
  }

  function ensureAgentCursor() {
    if (window.__wbAgentCursor && typeof window.__wbAgentCursor.moveTo === "function") {
      return window.__wbAgentCursor;
    }
    var CSS_TEXT = [
      ":host{all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;}",
      ".wb-ac-hl{position:fixed;left:0;top:0;width:0;height:0;opacity:0;pointer-events:none;box-sizing:border-box;border:2px solid #3b82f6;background:rgba(59,130,246,0.14);border-radius:6px;box-shadow:0 0 0 3px rgba(59,130,246,0.16);transition:opacity 220ms ease,left 120ms ease,top 120ms ease,width 120ms ease,height 120ms ease;}",
      ".wb-ac-ripple{position:fixed;left:0;top:0;width:28px;height:28px;margin-left:-14px;margin-top:-14px;border-radius:999px;border:2px solid #3b82f6;background:rgba(59,130,246,0.22);opacity:0;transform:scale(0.35);pointer-events:none;box-sizing:border-box;}",
      ".wb-ac-ripple.anim{animation:wb-ac-rip 420ms cubic-bezier(0.22,1,0.36,1) forwards;}",
      "@keyframes wb-ac-rip{0%{opacity:0.85;transform:scale(0.35);}100%{opacity:0;transform:scale(2.35);}}",
      ".wb-ac-ptr{position:fixed;left:0;top:0;opacity:0;pointer-events:none;will-change:transform,opacity;transition:transform 240ms cubic-bezier(0.22,1,0.36,1),opacity 220ms ease;}",
      ".wb-ac-svg{display:block;width:24px;height:24px;filter:drop-shadow(0 2px 5px rgba(0,0,0,0.42)) drop-shadow(0 0 2px rgba(59,130,246,0.55));transform-origin:2px 2px;transition:transform 110ms ease;}",
      ".wb-ac-svg.press{transform:scale(0.88);}",
      ".wb-ac-pill{position:absolute;left:18px;top:16px;padding:3px 9px;border-radius:999px;background:rgba(15,23,42,0.88);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);border:1px solid rgba(148,163,184,0.32);color:#f8fafc;font:500 11px/1.35 -apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC',system-ui,sans-serif;white-space:nowrap;max-width:210px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 6px 18px rgba(0,0,0,0.34);}",
      ".wb-ac-pill.flip-left{left:auto;right:12px;}",
      ".wb-ac-pill.flip-up{top:auto;bottom:14px;}",
      ".wb-ac-pill:empty{display:none;}",
    ].join("");

    var host = null;
    var shadow = null;
    var hlEl = null;
    var rippleEl = null;
    var ptrEl = null;
    var svgEl = null;
    var pillEl = null;
    var lastX = null;
    var lastY = null;
    var visible = false;
    var idleTimer = null;
    var hlTimer = null;
    var pressTimer = null;

    function mount() {
      if (host && document.documentElement && document.documentElement.contains(host)) return;
      host = document.getElementById("__wb_agent_cursor_host__");
      if (!host) {
        host = document.createElement("div");
        host.id = "__wb_agent_cursor_host__";
        host.setAttribute("data-wb-agent-cursor", "1");
        host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
      }
      if (!host.shadowRoot) {
        shadow = host.attachShadow({ mode: "open" });
        var styled = false;
        try {
          if (typeof CSSStyleSheet !== "undefined" && "adoptedStyleSheets" in shadow) {
            var sheet = new CSSStyleSheet();
            sheet.replaceSync(CSS_TEXT);
            shadow.adoptedStyleSheets = [sheet];
            styled = true;
          }
        } catch (_) {}
        if (!styled) {
          var styleEl = document.createElement("style");
          styleEl.textContent = CSS_TEXT;
          shadow.appendChild(styleEl);
        }
        hlEl = document.createElement("div");
        hlEl.className = "wb-ac-hl";
        rippleEl = document.createElement("div");
        rippleEl.className = "wb-ac-ripple";
        ptrEl = document.createElement("div");
        ptrEl.className = "wb-ac-ptr";

        var svgNS = "http://www.w3.org/2000/svg";
        svgEl = document.createElementNS(svgNS, "svg");
        svgEl.setAttribute("viewBox", "0 0 24 24");
        svgEl.setAttribute("class", "wb-ac-svg");
        var ring = document.createElementNS(svgNS, "circle");
        ring.setAttribute("cx", "3.2");
        ring.setAttribute("cy", "3.2");
        ring.setAttribute("r", "2.6");
        ring.setAttribute("fill", "none");
        ring.setAttribute("stroke", "#60a5fa");
        ring.setAttribute("stroke-width", "1.1");
        ring.setAttribute("opacity", "0.8");
        var arrow = document.createElementNS(svgNS, "path");
        arrow.setAttribute("d", "M2.5 2.2 L2.5 19.2 L7.2 14.8 L11.1 21.4 L13.8 20.0 L9.9 13.4 L16.2 13.4 Z");
        arrow.setAttribute("fill", "#111827");
        arrow.setAttribute("stroke", "#ffffff");
        arrow.setAttribute("stroke-width", "1.6");
        arrow.setAttribute("stroke-linejoin", "round");
        svgEl.appendChild(ring);
        svgEl.appendChild(arrow);

        pillEl = document.createElement("div");
        pillEl.className = "wb-ac-pill";
        ptrEl.appendChild(svgEl);
        ptrEl.appendChild(pillEl);
        shadow.appendChild(hlEl);
        shadow.appendChild(rippleEl);
        shadow.appendChild(ptrEl);
      } else {
        shadow = host.shadowRoot;
        hlEl = shadow.querySelector(".wb-ac-hl");
        rippleEl = shadow.querySelector(".wb-ac-ripple");
        ptrEl = shadow.querySelector(".wb-ac-ptr");
        svgEl = shadow.querySelector(".wb-ac-svg");
        pillEl = shadow.querySelector(".wb-ac-pill");
      }
      if (document.documentElement && !document.documentElement.contains(host)) {
        document.documentElement.appendChild(host);
      }
    }

    function clearTimers() {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (hlTimer) { clearTimeout(hlTimer); hlTimer = null; }
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    }

    function hideImmediate() {
      clearTimers();
      visible = false;
      if (hlEl) hlEl.style.opacity = "0";
      if (rippleEl) rippleEl.classList.remove("anim");
      if (ptrEl) ptrEl.style.opacity = "0";
      if (host) host.style.display = "none";
    }

    function moveTo(targetX, targetY, opts) {
      var o = opts || {};
      try {
        mount();
        if (!host || !ptrEl) return Promise.resolve();
        clearTimers();
        host.style.display = "";

        var vw = Math.max(60, window.innerWidth || 1280);
        var vh = Math.max(60, window.innerHeight || 800);
        var x = Math.max(4, Math.min(vw - 4, Math.round(Number(targetX || vw * 0.5))));
        var y = Math.max(4, Math.min(vh - 4, Math.round(Number(targetY || vh * 0.5))));

        if (lastX === null || lastY === null) {
          lastX = Math.max(16, Math.min(vw - 40, Math.round(vw * 0.65)));
          lastY = Math.max(16, Math.min(vh - 40, Math.round(vh * 0.22)));
        }

        if (hlEl) {
          if (o.rect && o.rect.width > 0 && o.rect.height > 0) {
            hlEl.style.left = Math.max(0, Math.round(o.rect.left)) + "px";
            hlEl.style.top = Math.max(0, Math.round(o.rect.top)) + "px";
            hlEl.style.width = Math.max(4, Math.round(o.rect.width)) + "px";
            hlEl.style.height = Math.max(4, Math.round(o.rect.height)) + "px";
            hlEl.style.opacity = "1";
          } else {
            hlEl.style.opacity = "0";
          }
        }

        if (pillEl) {
          pillEl.textContent = String(o.label || "").trim().slice(0, 32);
          pillEl.classList.toggle("flip-left", x > vw - 210);
          pillEl.classList.toggle("flip-up", y > vh - 56);
        }

        if (!visible) {
          ptrEl.style.transition = "none";
          ptrEl.style.transform = "translate3d(" + lastX + "px," + lastY + "px,0)";
          ptrEl.style.opacity = "1";
          void ptrEl.offsetWidth;
          ptrEl.style.transition = "transform 240ms cubic-bezier(0.22,1,0.36,1),opacity 220ms ease";
          visible = true;
        } else {
          ptrEl.style.opacity = "1";
        }

        ptrEl.style.transform = "translate3d(" + x + "px," + y + "px,0)";
        lastX = x;
        lastY = y;

        return new Promise(function (resolve) {
          setTimeout(function () {
            try {
              if (o.pulseClick && rippleEl && svgEl) {
                svgEl.classList.add("press");
                pressTimer = setTimeout(function () {
                  if (svgEl) svgEl.classList.remove("press");
                }, 130);
                rippleEl.style.left = x + "px";
                rippleEl.style.top = y + "px";
                rippleEl.classList.remove("anim");
                void rippleEl.offsetWidth;
                rippleEl.classList.add("anim");
              }
              if (hlEl && o.rect && o.rect.width > 0) {
                hlTimer = setTimeout(function () {
                  if (hlEl) hlEl.style.opacity = "0";
                }, 750);
              }
              idleTimer = setTimeout(function () {
                visible = false;
                if (ptrEl) ptrEl.style.opacity = "0";
                if (hlEl) hlEl.style.opacity = "0";
              }, 3500);
            } catch (_) {}
            resolve();
          }, 245);
        });
      } catch (_) {
        return Promise.resolve();
      }
    }

    var api = { moveTo: moveTo, hideImmediate: hideImmediate };
    window.__wbAgentCursor = api;
    return api;
  }
  ensureAgentCursor();

  function cursorPointForElement(el, fallbackX, fallbackY) {
    if (el && typeof el.getBoundingClientRect === "function") {
      var r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, rect: r };
      }
    }
    return {
      x: fallbackX !== undefined ? Number(fallbackX) : (window.innerWidth || 1280) / 2,
      y: fallbackY !== undefined ? Number(fallbackY) : (window.innerHeight || 800) / 2,
      rect: null,
    };
  }

  function collectInteractive(limit) {
    var nodes = document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="switch"],[contenteditable="true"],[tabindex]');
    var out = [];
    for (var i = 0; i < nodes.length && out.length < (limit || 80); i++) {
      var el = nodes[i];
      if (!isVisible(el)) continue;
      if (isInternalOverlay(el)) continue;
      var r = el.getBoundingClientRect();
      var txt = (el.innerText || el.textContent || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 120);
      out.push({
        index: out.length,
        tag: (el.tagName || "").toLowerCase(),
        role: el.getAttribute("role") || "",
        text: txt,
        value: typeof el.value === "string" ? el.value.slice(0, 120) : "",
        placeholder: el.getAttribute("placeholder") || "",
        href: el.getAttribute("href") || "",
        disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
        selector: uniqueSelector(el),
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      });
    }
    return out;
  }

  function findByText(text) {
    var needle = String(text || "").trim().toLowerCase();
    if (!needle) return null;
    var interactive = document.querySelectorAll('button,a,[role="button"],[role="link"],[role="tab"],input[type="submit"],input[type="button"],label');
    var exact = null;
    var partial = null;
    for (var i = 0; i < interactive.length; i++) {
      var el = interactive[i];
      if (!isVisible(el) || isInternalOverlay(el)) continue;
      var t = (el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().toLowerCase();
      if (t === needle) { exact = el; break; }
      if (!partial && t.indexOf(needle) >= 0) partial = el;
    }
    if (exact || partial) return exact || partial;
    var all = document.querySelectorAll("*");
    for (var j = 0; j < all.length; j++) {
      var n = all[j];
      if (!isVisible(n) || isInternalOverlay(n) || n.children.length > 3) continue;
      var nt = (n.innerText || n.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase();
      if (nt === needle) return n;
      if (!partial && nt.indexOf(needle) >= 0) partial = n;
    }
    return partial;
  }

  function setNativeValue(el, val) {
    var proto = el.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
      : el.tagName === "INPUT"
        ? window.HTMLInputElement && window.HTMLInputElement.prototype
        : null;
    var desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
    if (desc && typeof desc.set === "function") desc.set.call(el, val);
    else el.value = val;
  }

  function scrollElementWithinFrame(el, isBackground) {
    if (!el) return;
    if (!isBackground) {
      if (typeof el.scrollIntoView === "function") {
        try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
      }
      return;
    }
    // In background/offscreen iframe, only scroll the iframe's own window so ancestor frames never scroll.
    try {
      var r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      var vh = window.innerHeight || 800;
      if (r && (r.top < 0 || r.bottom > vh)) {
        var nextY = Math.max(0, Math.round((window.scrollY || 0) + r.top - vh / 2 + r.height / 2));
        window.scrollTo(window.scrollX || 0, nextY);
      }
    } catch (_) {}
  }

  function focusElementSafely(el, isBackground) {
    if (!el) return;
    if (isBackground) {
      // Avoid stealing top-level window focus from human input; emit minimal focus events on editable/form controls.
      var tag = String(el.tagName || "").toUpperCase();
      var isFormControl = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(el.isContentEditable);
      if (isFormControl && typeof el.dispatchEvent === "function") {
        try {
          if (typeof FocusEvent === "function") {
            el.dispatchEvent(new FocusEvent("focus", { bubbles: false }));
            el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
          } else {
            el.dispatchEvent(new Event("focus", { bubbles: false }));
          }
        } catch (_) {}
      }
      return;
    }
    if (typeof el.focus === "function") {
      try {
        el.focus({ preventScroll: true });
      } catch (_) {
        try { el.focus(); } catch (__) {}
      }
    }
  }

  async function runBrowserCommand(action, params) {
    var p = params || {};
    var isBg = p.background === true;
    var skipCursor = isBg || p.noCursor === true;
    if (action === "state") {
      var sample = collectInteractive(40);
      return {
        url: resolveRealPageUrl(),
        title: document.title || "",
        readyState: document.readyState || "",
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          scrollX: Math.round(window.scrollX || 0),
          scrollY: Math.round(window.scrollY || 0),
        },
        textSnippet: String((document.body && document.body.innerText) || "").replace(/\\s+/g, " ").trim().slice(0, 1500),
        interactiveCount: sample.length,
        interactiveSample: sample,
      };
    }
    if (action === "dom") {
      var mode = String(p.mode || "interactive").toLowerCase();
      var maxChars = Math.max(200, Math.min(50000, Number(p.maxChars || 12000)));
      if (mode === "interactive") {
        var items = collectInteractive(80);
        return { mode: "interactive", url: resolveRealPageUrl(), count: items.length, elements: items };
      }
      var root = p.selector ? document.querySelector(p.selector) : document.body;
      if (!root) throw new Error("Element not found: " + p.selector);
      if (mode === "html") {
        var html = String(root.outerHTML || "");
        return { mode: "html", selector: p.selector || "body", truncated: html.length > maxChars, content: html.slice(0, maxChars) };
      }
      var txt = String(root.innerText || root.textContent || "");
      return { mode: "text", selector: p.selector || "body", truncated: txt.length > maxChars, content: txt.slice(0, maxChars) };
    }
    if (action === "click") {
      var target = null;
      if (p.selector) target = document.querySelector(p.selector);
      else if (p.text) target = findByText(p.text);
      else if (p.x !== undefined && p.y !== undefined) target = document.elementFromPoint(Number(p.x), Number(p.y));
      if (!target) throw new Error("Click target not found");
      scrollElementWithinFrame(target, isBg);
      var clickTxt = String(target.innerText || target.textContent || target.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
      if (!skipCursor) {
        var ptClick = cursorPointForElement(target, p.x, p.y);
        var cx = (!p.selector && !p.text && p.x !== undefined) ? Number(p.x) : ptClick.x;
        var cy = (!p.selector && !p.text && p.y !== undefined) ? Number(p.y) : ptClick.y;
        var clickLabel = "点击 " + (clickTxt ? clickTxt.slice(0, 18) : "<" + (target.tagName || "el").toLowerCase() + ">");
        await ensureAgentCursor().moveTo(cx, cy, { label: clickLabel, rect: ptClick.rect, pulseClick: true });
      }
      focusElementSafely(target, isBg);
      ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(function (type) {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      });
      return {
        clicked: true,
        selector: uniqueSelector(target),
        tag: (target.tagName || "").toLowerCase(),
        text: clickTxt.slice(0, 120),
      };
    }
    if (action === "type" || action === "fill") {
      var el = p.selector ? document.querySelector(p.selector) : document.activeElement;
      if (!el) throw new Error("Input element not found: " + (p.selector || ""));
      scrollElementWithinFrame(el, isBg);
      if (!skipCursor) {
        var ptType = cursorPointForElement(el);
        await ensureAgentCursor().moveTo(ptType.x, ptType.y, { label: "输入文本", rect: ptType.rect, pulseClick: false });
      }
      focusElementSafely(el, isBg);
      var text = String(p.text ?? p.value ?? "");
      var shouldClear = p.clear !== false;
      if (el.isContentEditable) {
        el.textContent = shouldClear ? text : String(el.textContent || "") + text;
      } else {
        var nextVal = shouldClear ? text : String(el.value || "") + text;
        setNativeValue(el, nextVal);
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (p.pressEnter || p.enter) {
        ["keydown", "keypress", "keyup"].forEach(function (kt) {
          el.dispatchEvent(new KeyboardEvent(kt, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        });
      }
      return { filled: true, selector: uniqueSelector(el), valueLength: text.length };
    }
    if (action === "select") {
      var sel = p.selector ? document.querySelector(p.selector) : null;
      if (!sel) throw new Error("Select element not found: " + (p.selector || ""));
      scrollElementWithinFrame(sel, isBg);
      if (!skipCursor) {
        var ptSel = cursorPointForElement(sel);
        var selLabel = p.value !== undefined && String(p.value).trim() ? "选择 " + String(p.value).trim().slice(0, 18) : "选择";
        await ensureAgentCursor().moveTo(ptSel.x, ptSel.y, { label: selLabel, rect: ptSel.rect, pulseClick: false });
      }
      focusElementSafely(sel, isBg);
      sel.value = String(p.value ?? "");
      sel.dispatchEvent(new Event("input", { bubbles: true }));
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return { selected: true, selector: uniqueSelector(sel), value: sel.value };
    }
    if (action === "scroll") {
      var scroller = p.selector ? document.querySelector(p.selector) : null;
      if (!skipCursor) {
        var ptScr = cursorPointForElement(scroller);
        await ensureAgentCursor().moveTo(ptScr.x, ptScr.y, { label: "滚动", rect: ptScr.rect, pulseClick: false });
      }
      if (scroller) {
        if (p.deltaY !== undefined || p.deltaX !== undefined) {
          scroller.scrollBy(Number(p.deltaX || 0), Number(p.deltaY || 0));
        } else {
          scroller.scrollTo(Number(p.x ?? scroller.scrollLeft), Number(p.y ?? scroller.scrollTop));
        }
        return { scrollX: Math.round(scroller.scrollLeft), scrollY: Math.round(scroller.scrollTop) };
      }
      if (p.deltaY !== undefined || p.deltaX !== undefined) {
        window.scrollBy(Number(p.deltaX || 0), Number(p.deltaY || 0));
      } else {
        window.scrollTo(Number(p.x ?? window.scrollX), Number(p.y ?? window.scrollY));
      }
      return { scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
    }
    if (action === "press_key") {
      var key = String(p.key || "");
      if (!key) throw new Error("Missing key");
      var kTarget = p.selector ? document.querySelector(p.selector) : (document.activeElement || document.body);
      if (!skipCursor) {
        var ptKey = cursorPointForElement(kTarget && kTarget !== document.body ? kTarget : null);
        await ensureAgentCursor().moveTo(ptKey.x, ptKey.y, { label: "按键 " + key.slice(0, 16), rect: ptKey.rect, pulseClick: false });
      }
      if (kTarget && p.selector) focusElementSafely(kTarget, isBg);
      ["keydown", "keypress", "keyup"].forEach(function (kt) {
        (kTarget || document.body).dispatchEvent(new KeyboardEvent(kt, { key: key, bubbles: true, cancelable: true }));
      });
      return { pressed: true, key: key };
    }
    if (action === "wait_for") {
      var timeoutMs = Math.max(100, Math.min(30000, Number(p.timeoutMs || 10000)));
      var t0 = Date.now();
      while (Date.now() - t0 <= timeoutMs) {
        if (p.selector) {
          var found = document.querySelector(p.selector);
          if (found && isVisible(found)) return { matched: true, selector: p.selector, elapsedMs: Date.now() - t0 };
        } else if (p.text) {
          if (String((document.body && document.body.innerText) || "").indexOf(String(p.text)) >= 0) {
            return { matched: true, text: p.text, elapsedMs: Date.now() - t0 };
          }
        } else {
          return { matched: true, elapsedMs: 0 };
        }
        await new Promise(function (r) { setTimeout(r, 100); });
      }
      throw new Error("wait_for timed out after " + timeoutMs + "ms");
    }
    if (action === "eval") {
      var expr = String(p.expression || p.code || "").trim();
      if (!expr) throw new Error("Missing expression");
      var AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
      var fn;
      try {
        fn = new AsyncFn("return (" + expr + ");");
      } catch (_) {
        fn = new AsyncFn(expr);
      }
      var val = await fn();
      var serialized;
      try {
        var json = JSON.stringify(val);
        serialized = json && json.length > 16384 ? json.slice(0, 16384) + "...[truncated]" : (val === undefined ? null : JSON.parse(json));
      } catch (_) {
        serialized = safeStringify(val, 16384);
      }
      return { value: serialized };
    }
    throw new Error("Unsupported iframe browser command: " + action);
  }

  window.addEventListener("message", function (ev) {
    if (!ev || ev.source !== window.parent || ev.origin !== window.location.origin || !ev.data || typeof ev.data !== "object") return;
    if (ev.data.type !== "workbench-browser-cmd") return;
    var cmdId = String(ev.data.cmdId || "");
    var action = String(ev.data.action || "");
    var params = ev.data.params || {};
    Promise.resolve()
      .then(function () { return runBrowserCommand(action, params); })
      .then(function (result) {
        try { window.parent.postMessage({ type: "workbench-browser-cmd-result", cmdId: cmdId, ok: true, result: result }, window.location.origin); } catch (_) {}
      })
      .catch(function (err) {
        try { window.parent.postMessage({ type: "workbench-browser-cmd-result", cmdId: cmdId, ok: false, error: err && err.message ? err.message : String(err) }, window.location.origin); } catch (_) {}
      });
  });
})();
</script>`;
}

function stripFrameAncestorsFromCsp(cspValue) {
  if (!cspValue) return "";
  const list = Array.isArray(cspValue) ? cspValue : [String(cspValue)];
  const cleaned = list
    .map((policy) =>
      String(policy)
        .split(";")
        .map((d) => d.trim())
        .filter((d) => d && !/^frame-ancestors\b/i.test(d))
        .join("; "),
    )
    .filter(Boolean);
  return cleaned.join(", ");
}

function injectProxyScriptsIntoHtml(html, telemetryTag, inspectorTag) {
  let out = html;
  if (telemetryTag) {
    if (/<head(?:\s[^>]*)?>/i.test(out)) {
      out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${telemetryTag}`);
    } else if (/<html(?:\s[^>]*)?>/i.test(out)) {
      out = out.replace(/<html(?:\s[^>]*)?>/i, (m) => `${m}${telemetryTag}`);
    } else {
      out = `${telemetryTag}${out}`;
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

function normalizeConfigWithPlugins(rawCfg, profile = null, pluginHost = null) {
  const base = rawCfg && typeof rawCfg === "object" && !Array.isArray(rawCfg) ? { ...rawCfg } : {};
  if (!pluginHost || typeof pluginHost.normalizePluginConfigs !== "function") {
    return base;
  }
  const hadIsDev = Object.prototype.hasOwnProperty.call(base, "isDev");
  const hadMode = Object.prototype.hasOwnProperty.call(base, "mode");
  const input = {
    ...base,
    ...(!hadIsDev && profile ? { isDev: Boolean(profile.isDev) } : {}),
    ...(!hadMode && profile?.mode ? { mode: profile.mode } : {}),
  };
  const normalized = pluginHost.normalizePluginConfigs(input);
  if (!hadIsDev) delete normalized.isDev;
  if (!hadMode) delete normalized.mode;
  return normalized;
}

function normalizeBridgeConfig(rawCfg, dataDir, profile = null, pluginHost = null) {
  const normalized = normalizeConfigWithPlugins(rawCfg, profile, pluginHost);
  return {
    ...normalized,
    stateFile: path.resolve(dataDir, rawCfg.stateFile || "state/sessions.json"),
    auditLogPath: path.resolve(dataDir, rawCfg.auditLogPath || "state/audit.jsonl"),
  };
}

function stopStandaloneBridgeIfRunning(rootDir, logger) {
  const pidFile = path.join(rootDir, "state", "bridge.pid");
  if (!fs.existsSync(pidFile)) return false;
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      process.kill(pid, 0);
      logger.log?.(`[admin] stopping standalone bridge PID=${pid} to take over management`);
      process.kill(pid, "SIGTERM");
      try { fs.unlinkSync(pidFile); } catch {}
      return true;
    }
  } catch {
    try { fs.unlinkSync(pidFile); } catch {}
  }
  return false;
}

export function buildAugmentedCommandEnv(extraEnv = null, baseEnv = process.env) {
  const merged = { ...(baseEnv || {}), ...(extraEnv || {}) };
  const pathKey = Object.keys(merged).find((k) => k.toLowerCase() === "path") || "PATH";
  const existingDirs = String(merged[pathKey] || "")
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const home = os.homedir();
  const fallbackDirs = [
    process.execPath ? path.dirname(process.execPath) : "",
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".cargo", "bin"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].filter(Boolean);
  const seen = new Set(existingDirs);
  const outDirs = [...existingDirs];
  for (const dir of fallbackDirs) {
    if (!seen.has(dir)) {
      seen.add(dir);
      outDirs.push(dir);
    }
  }
  merged[pathKey] = outDirs.join(path.delimiter);
  return merged;
}

function runCommandAsync(cmd, args, { env, timeoutMs = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: buildAugmentedCommandEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Command timed out: ${cmd} ${args.join(" ")}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr });
    });
  });
}

const MACOS_PICK_FOLDERS_SCRIPT = [
  'set picked to choose folder with prompt "选择要添加到工作区的文件夹" with multiple selections allowed',
  "if class of picked is not list then",
  "  set picked to {picked}",
  "end if",
  "set outLines to {}",
  "repeat with f in picked",
  "  set end of outLines to POSIX path of f",
  "end repeat",
  "set AppleScript's text item delimiters to linefeed",
  "return outLines as text",
].join("\n");

async function pickLocalFoldersMacOs({ timeoutMs = 180000 } = {}) {
  let res;
  try {
    res = await runCommandAsync("osascript", ["-e", MACOS_PICK_FOLDERS_SCRIPT], { timeoutMs });
  } catch (err) {
    const wrapped = new Error(`无法打开系统目录选择窗口：${err.message}`);
    wrapped.statusCode = 503;
    throw wrapped;
  }
  if (res.code !== 0) {
    const errText = String(res.stderr || res.stdout || "").trim();
    if (/\(-128\)/.test(errText) || /User canceled|用户已取消/i.test(errText)) {
      return { canceled: true, paths: [] };
    }
    const err = new Error(`无法打开系统目录选择窗口：${errText || `osascript 退出码 ${res.code}`}`);
    err.statusCode = 503;
    throw err;
  }
  const rawLines = String(res.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    canceled: false,
    paths: normalizeWorkspaceFolders(rawLines),
  };
}

export function createAdminServer(options = {}) {
  const envSource = options.env || process.env;
  const codeDir = path.resolve(options.codeDir || ROOT_DIR);
  const profile = resolveRuntimeProfile({
    mode: options.mode,
    dev: options.dev,
    codeDir,
    dataDir: options.dataDir || options.rootDir,
    rootDir: options.rootDir,
    configPath: options.configPath,
    port: options.port,
    autoStartBridge: options.autoStartBridge,
    autoStartMrPolling: options.autoStartMrPolling,
    env: envSource,
  });
  const rootDir = profile.dataDir;
  const uiDir = options.uiDir || path.join(codeDir, "src", "ui");
  const configPath = profile.configPath;
  const port = profile.port;
  let actualListeningPort = port;
  let serverStarted = false;
  let tunnelServer = null;
  let actualTunnelPort = 0;
  let tunnelSyncQueue = Promise.resolve();
  let syncTunnelListenerRef = null;
  let tlsServer = null;
  let actualTlsPort = null;
  const autoStartBridge = profile.autoStartBridge;
  const autoStartMrPolling = profile.autoStartMrPolling;
  const logFilePath = path.join(rootDir, "state", "admin.log");

  const recentLogs = [];
  const sseClients = new Set();
  const nativeBrowserClients = new Set();
  let browserStreamWsServer = null;
  const sessionTitleMap = new Map();
  let chatsRev = 0;
  let workspacesRev = 0;
  let auditRev = 0;
  let inboxRev = 0;
  let mrRev = 0;
  let permRev = 0;
  let autoRev = 0;

  let sseDeltaBusRef = null;
  let sseBackpressureFallback = createSseBackpressureController({
    softBytes: SSE_SOFT_BACKPRESSURE_BYTES,
    hardBytes: SSE_MAX_BACKPRESSURE_BYTES,
    graceMs: SSE_BACKPRESSURE_GRACE_MS,
    logger: null,
    tag: "admin-sse",
  });

  const writeToSseClients = (clients, payload, { droppable = false } = {}) => {
    if (clients.size === 0) return;
    let handledResponses = null;
    if (clients === sseClients && sseDeltaBusRef) {
      const writeRes = sseDeltaBusRef.writeRawToAll(payload, { droppable, trackBytes: false });
      handledResponses = writeRes.handledResponses;
    }
    for (const res of clients) {
      if (handledResponses && handledResponses.has(res)) continue;
      const decision = sseBackpressureFallback.check(res, {
        droppable,
        clientId: res._sseClientId || "native",
      });
      if (decision.action === "dead") {
        clients.delete(res);
        continue;
      }
      if (decision.action === "disconnect") {
        clients.delete(res);
        sseBackpressureFallback.reset(res);
        try {
          res.destroy();
        } catch {}
        if (decision.logMessage) {
          logger?.warn?.(decision.logMessage);
        }
        continue;
      }
      if (decision.action === "drop") {
        continue;
      }
      try {
        res.write(payload);
        sseBackpressureFallback.afterWrite(res);
      } catch {
        sseBackpressureFallback.reset(res);
        clients.delete(res);
      }
    }
  };

  const broadcastSseRaw = (payload, opts) => writeToSseClients(sseClients, payload, opts);
  const broadcastNativeSseRaw = (payload, opts) => writeToSseClients(nativeBrowserClients, payload, opts);

  const broadcastSse = (eventName, data, opts = null) => {
    if (sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    const droppable =
      opts && typeof opts.droppable === "boolean" ? opts.droppable : SSE_DROPPABLE_EVENTS.has(eventName);
    broadcastSseRaw(payload, { droppable });
  };

  const broadcastNativeSse = (eventName, data, opts = null) => {
    if (nativeBrowserClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    const droppable =
      opts && typeof opts.droppable === "boolean" ? opts.droppable : SSE_DROPPABLE_EVENTS.has(eventName);
    broadcastNativeSseRaw(payload, { droppable });
  };

  const cleanNotifyText = (value, maxLen) =>
    String(value ?? "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim()
      .slice(0, maxLen);

  const stateDirPath = path.join(rootDir, "state");
  let webPushManager = null;

  const notifyDesktop = ({ title = "", subtitle = "", body = "", chatId = "", itemId = "" } = {}) => {
    const safeItemId = String(itemId || "").trim();
    const id = safeItemId || `notif-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    if (options.notifyMacOs === false) {
      return { delivered: false, channel: "disabled", id };
    }
    const payload = {
      id,
      title: cleanNotifyText(title, 80) || "Agent Workbench",
      subtitle: cleanNotifyText(subtitle, 100),
      body: cleanNotifyText(body, 220),
      chatId: String(chatId || "").trim(),
      itemId: safeItemId || id,
      ts: Date.now(),
    };
    if (options.webPushEnabled !== false && webPushManager && typeof webPushManager.notify === "function") {
      const hasSubscribers =
        typeof webPushManager.getSubscriptionCount === "function"
          ? webPushManager.getSubscriptionCount() > 0
          : true;
      if (hasSubscribers) {
        const pushUrl = payload.chatId ? `/?chatId=${encodeURIComponent(payload.chatId)}` : "/";
        void Promise.resolve()
          .then(() => webPushManager.notify({ ...payload, url: pushUrl }))
          .catch((err) => {
            logger.warn?.(`[web-push] async notify failed: ${err?.message || err}`);
          });
      }
    }
    if (nativeBrowserClients.size > 0) {
      broadcastNativeSse("desktop_notify", payload);
      logger.log?.(
        `[notify] desktop_notify id=${payload.id} channel=native_sse chatId=${payload.chatId || "-"} native=${nativeBrowserClients.size} sse=${sseClients.size}`,
      );
      return { delivered: true, channel: "native_sse", id: payload.id };
    }
    if (sseClients.size > 0) {
      broadcastSse("desktop_notify", payload);
      logger.log?.(
        `[notify] desktop_notify id=${payload.id} channel=web_sse chatId=${payload.chatId || "-"} native=${nativeBrowserClients.size} sse=${sseClients.size}`,
      );
      return { delivered: true, channel: "web_sse", id: payload.id };
    }
    logger.log?.(
      `[notify] desktop_notify id=${payload.id} channel=none chatId=${payload.chatId || "-"} native=${nativeBrowserClients.size} sse=${sseClients.size}`,
    );
    return { delivered: false, channel: "none", id: payload.id };
  };

  // Async buffered log writer to avoid sync mkdirSync + appendFileSync on every log line
  let logDirEnsured = false;
  let pendingLogLines = [];
  let logFlushTimer = null;
  let logWriteChain = Promise.resolve();

  const flushLogsAsync = () => {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    if (pendingLogLines.length === 0) return;
    const chunk = pendingLogLines.join("");
    pendingLogLines = [];
    logWriteChain = logWriteChain.then(async () => {
      try {
        if (!logDirEnsured) {
          await fs.promises.mkdir(path.dirname(logFilePath), { recursive: true });
          logDirEnsured = true;
        }
        await fs.promises.appendFile(logFilePath, chunk, "utf8");
      } catch {
        logDirEnsured = false;
      }
    });
  };

  const flushLogsSync = () => {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    if (pendingLogLines.length === 0) return;
    const chunk = pendingLogLines.join("");
    pendingLogLines = [];
    try {
      if (!logDirEnsured) {
        fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
        logDirEnsured = true;
      }
      fs.appendFileSync(logFilePath, chunk, "utf8");
    } catch {
      // Non-fatal
    }
  };

  const pushLog = (level, msg) => {
    const entry = { ts: Date.now(), level, message: String(msg) };
    recentLogs.push(entry);
    if (recentLogs.length > 350) {
      recentLogs.splice(0, recentLogs.length - 300);
    }
    pendingLogLines.push(`[${new Date(entry.ts).toISOString()}] [${level}] ${entry.message}\n`);
    if (pendingLogLines.length >= 64) {
      flushLogsAsync();
    } else if (!logFlushTimer) {
      logFlushTimer = setTimeout(flushLogsAsync, 50);
      logFlushTimer.unref?.();
    }
    broadcastSse("log", entry);
  };

  const logger = {
    log: (...args) => {
      const text = args.map(String).join(" ");
      console.log(text);
      pushLog("info", text);
    },
    warn: (...args) => {
      const text = args.map(String).join(" ");
      console.warn(text);
      pushLog("warn", text);
    },
    error: (...args) => {
      const text = args.map(String).join(" ");
      console.error(text);
      pushLog("error", text);
    },
  };

  let rawConfig = options.initialConfig
    ? { ...options.initialConfig }
    : loadOrBootstrapConfig({ configPath, codeDir, mode: profile.mode });

  const resolvedWebPushSubject = [
    options.webPushSubject,
    envSource.WORKBENCH_VAPID_SUBJECT,
    rawConfig?.webPush?.subject,
  ].find((cand) => cand !== undefined && cand !== null && String(cand).trim() !== "");

  webPushManager =
    options.webPushManager ||
    createWebPushManager({
      stateDir: stateDirPath,
      logger,
      fetchImpl: options.webPushFetchImpl,
      dnsLookupImpl: options.webPushDnsLookupImpl,
      subject: resolvedWebPushSubject !== undefined ? String(resolvedWebPushSubject).trim() : undefined,
    });

  const normalizeRemoteCfg = (raw) => normalizeRemoteAccessConfig(raw, { isDev: profile.isDev });
  const normalizeCollabCfg = (raw) => {
    const base = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    return {
      ...base,
      ...normalizeCollabRecoveryConfig(base),
      autoCompact: normalizeCollabAutoCompactConfig(base.autoCompact),
    };
  };

  const explicitHost = String(options.host || "").trim();
  const envHost = String(envSource.WORKBENCH_ADMIN_HOST || "").trim();
  const initialRemoteConfig = normalizeRemoteCfg(rawConfig.remoteAccess);
  const host =
    explicitHost ||
    envHost ||
    (initialRemoteConfig.enabled ? initialRemoteConfig.host || DEFAULT_ADMIN_HOST : DEFAULT_ADMIN_HOST);

  const rawOptTunnelPort =
    options.tunnelPort !== undefined && options.tunnelPort !== null && options.tunnelPort !== ""
      ? Number(options.tunnelPort)
      : envSource.WORKBENCH_TUNNEL_PORT !== undefined && envSource.WORKBENCH_TUNNEL_PORT !== ""
        ? Number(envSource.WORKBENCH_TUNNEL_PORT)
        : undefined;
  const explicitTunnelPort =
    rawOptTunnelPort !== undefined &&
    Number.isInteger(rawOptTunnelPort) &&
    rawOptTunnelPort >= 0 &&
    rawOptTunnelPort <= 65535
      ? rawOptTunnelPort
      : undefined;

  const disableLocalPlugins =
    options.disableLocalPlugins !== undefined
      ? Boolean(options.disableLocalPlugins)
      : Boolean(profile.disableLocalPlugins);

  const pluginHost =
    options.pluginHost ||
    createPluginHost({
      codeDir,
      dataDir: rootDir,
      config: rawConfig,
      disableLocalPlugins,
      extraDirs: Array.isArray(options.pluginDirs) ? options.pluginDirs : [],
      logger,
      env: envSource,
    });

  const remoteAuth = new RemoteAuthManager({
    dataDir: rootDir,
    config: rawConfig.remoteAccess || {},
    isDev: profile.isDev,
    activeListeningHost: host,
    now: options.now,
    logger,
  });

  const redactConfigForClient = (cfg) => {
    if (!cfg || typeof cfg !== "object") return cfg;
    const normalized = normalizeConfigWithPlugins(cfg, profile, pluginHost);
    const out = {
      ...normalized,
      collab: normalizeCollabCfg(normalized.collab || normalized.orchestrator || {}),
      voice: normalizeVoiceConfig(normalized.voice || {}),
      lockedUse: normalizeLockedUseConfig(normalized.lockedUse || {}),
    };
    if (cfg.remoteAccess && typeof cfg.remoteAccess === "object" && !Array.isArray(cfg.remoteAccess)) {
      out.remoteAccess = {
        ...cfg.remoteAccess,
        passwordHash: "",
        hasPassword: Boolean(cfg.remoteAccess.passwordHash),
      };
    }
    for (const [key, value] of Object.entries(out)) {
      if (key === "remoteAccess" || !value || typeof value !== "object" || Array.isArray(value)) continue;
      if (typeof value.token === "string") {
        out[key] = {
          ...value,
          token: "",
          hasToken: Boolean(value.token.trim()),
        };
      }
    }
    return out;
  };

  const persistRawConfigAtomic = (cfg) => {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, configPath);
  };

  const closeRevokedSseClients = (revokedSessionId = null) => {
    for (const clientSet of [sseClients, nativeBrowserClients]) {
      for (const clientRes of [...clientSet]) {
        const sid = clientRes._remoteSessionId;
        if (!sid) continue;
        if (revokedSessionId === null || sid === revokedSessionId) {
          clientSet.delete(clientRes);
          try {
            clientRes.end();
          } catch {
            // Ignore close errors
          }
        }
      }
    }
  };

  const ensureRemotePasswordOnStartup = () => {
    const currentRemote = normalizeRemoteCfg(rawConfig.remoteAccess);
    const configuredTunnelPort =
      explicitTunnelPort !== undefined ? explicitTunnelPort : currentRemote.tunnelPort;
    const willStartTunnel =
      (currentRemote.enabled && configuredTunnelPort > 0) ||
      (explicitTunnelPort !== undefined && explicitTunnelPort > 0);
    const needsPassword = currentRemote.enabled || !isLoopbackHost(host) || willStartTunnel;
    if (!needsPassword || currentRemote.passwordHash) return;

    const envPwd = String(envSource.WORKBENCH_REMOTE_PASSWORD || "");
    let passwordHash = "";
    let generatedPasscode = "";
    if (envPwd.length >= 6) {
      passwordHash = hashPassword(envPwd);
      logger.log("[remote-auth] Initialized remote access password from WORKBENCH_REMOTE_PASSWORD.");
    } else {
      if (envPwd.length > 0) {
        logger.warn(
          "[remote-auth] WORKBENCH_REMOTE_PASSWORD is shorter than 6 characters; generating a random initial password instead.",
        );
      }
      generatedPasscode = generateInitialPasscode(16);
      passwordHash = hashPassword(generatedPasscode);
    }

    const nextRemote = {
      ...currentRemote,
      passwordHash,
    };
    rawConfig = {
      ...rawConfig,
      remoteAccess: nextRemote,
    };
    persistRawConfigAtomic(rawConfig);
    remoteAuth.applyConfig(nextRemote);

    if (generatedPasscode) {
      logger.warn(
        `[remote-auth] Non-loopback/remote access active (${host}) with no password configured. ` +
          `Auto-generated initial password (logged ONCE): ${generatedPasscode}`,
      );
      flushLogsSync();
    }
  };
  let cachedModels = null;
  let cachedModelsAt = 0;

  const initialMemoryConfig = normalizeMemoryConfig(rawConfig.memory || {});
  const memoryStore =
    options.memoryStore ||
    new MemoryStore({
      rootDir,
      storageDir: initialMemoryConfig.storageDir,
      repoMap: rawConfig.mrReview?.repoMap || {},
      logger,
    });
  memoryStore.load();

  const workspaceStore =
    options.workspaceStore ||
    new WorkspaceStore({
      rootDir,
      stateDir: path.join(rootDir, "state"),
      logger,
    });
  const runtimePlatform = options.platform || process.platform;
  const pickFoldersFn = typeof options.pickFolders === "function" ? options.pickFolders : pickLocalFoldersMacOs;

  const memoryDistiller =
    options.memoryDistiller ||
    new MemoryDistiller({
      memoryStore,
      config: initialMemoryConfig,
      agentConfig: rawConfig.agent || {},
      repoMap: rawConfig.mrReview?.repoMap || {},
      runDistillLlm: options.runDistillLlm || null,
      logger,
    });

  const hasCustomChatSessionFactory = Boolean(
    options.chatSessionFactory || options.orchestratorSessionFactory,
  );
  const sessionPoolCfg = rawConfig.sessionPool || rawConfig.collab?.sessionPool || {};
  const sessionPoolManager =
    options.sessionPoolManager !== undefined
      ? options.sessionPoolManager
      : !hasCustomChatSessionFactory && sessionPoolCfg.enabled !== false
        ? new SessionPoolManager({
            maxWarmSessions: sessionPoolCfg.maxWarmSessions ?? 8,
            maxStandbyPerProfile: sessionPoolCfg.maxStandbyPerProfile ?? 2,
            maxTotalProcesses: sessionPoolCfg.maxTotalProcesses ?? 12,
            warmIdleTtlMs: sessionPoolCfg.warmIdleTtlMs ?? 15 * 60 * 1000,
            standbyIdleTtlMs: sessionPoolCfg.standbyIdleTtlMs ?? 10 * 60 * 1000,
            sweepIntervalMs: sessionPoolCfg.sweepIntervalMs ?? 30 * 1000,
            factories: createProviderSessionFactories({
              getRawConfig: () => rawConfig,
              logger,
            }),
          })
        : null;

  const bridge =
    options.bridge ||
    new AgentBridge(normalizeBridgeConfig(rawConfig, rootDir, profile, pluginHost), {
      pluginHost,
      profile,
      memoryStore,
      logger,
      ...(options.channels ? { channels: options.channels } : {}),
      ...(options.client ? { client: options.client } : {}),
    });

  const attachSessionPoolToBridge = () => {
    if (options.bridge || !sessionPoolManager) return;
    if (bridge?.agentRunner && typeof bridge.agentRunner.setSessionPoolManager === "function") {
      bridge.agentRunner.setSessionPoolManager(sessionPoolManager);
    }
  };
  attachSessionPoolToBridge();
  const worktreeManager =
    options.worktreeManager ||
    new WorktreeManager({
      rootDir,
      config: rawConfig.mrReview || {},
      logger,
    });

  let codeReviewGateway = options.codeReviewGateway || options.mrGateway || null;
  if (codeReviewGateway) {
    codeReviewGateway.attachBridge?.(bridge);
    codeReviewGateway.setDesktopNotifier?.(notifyDesktop);
    bridge.setCodeReviewGateway?.(codeReviewGateway);
  }

  const extractPreviewConfig = (cfg) => {
    const pv = cfg?.preview && typeof cfg.preview === "object" ? cfg.preview : {};
    return {
      domainSuffix: String(pv.domainSuffix || "").trim() || DEFAULT_PREVIEW_DOMAIN_SUFFIX,
      usePortless: pv.usePortless !== undefined ? Boolean(pv.usePortless) : true,
      repoCommands:
        pv.repoCommands && typeof pv.repoCommands === "object" && !Array.isArray(pv.repoCommands)
          ? { ...pv.repoCommands }
          : {},
    };
  };

  const initialPreviewConfig = extractPreviewConfig(rawConfig);

  let inboxBroadcastTimer = null;
  const usageLedger = options.usageLedger || createUsageLedger({ dataDir: rootDir });
  const quotaCollector =
    options.quotaCollector ||
    createQuotaCollector({
      dataDir: rootDir,
      autoStart: !options.disableQuotaAutoStart && !options.disableBackgroundJobs,
    });
  const standardHooks = options.standardHooks || new StandardHooksManager({ dataDir: rootDir, logger });
  const deliveryJournal = options.deliveryJournal || new DeliveryJournal({ dataDir: rootDir, logger });
  const cursorChangeLog = options.cursorChangeLog || new CursorChangeLog();
  const recordSyncChange = (type, payload = {}) => {
    try {
      const entry = { type, revision: chatsRev, ts: Date.now(), ...payload };
      if (typeof cursorChangeLog.append === "function") cursorChangeLog.append(entry);
      else cursorChangeLog.record(entry);
    } catch {}
  };

  let emitInboxNowRef = () => {};
  const scheduleInboxBroadcast = () => {
    if (sseClients.size === 0) return;
    if (inboxBroadcastTimer) return;
    inboxBroadcastTimer = setTimeout(() => {
      inboxBroadcastTimer = null;
      emitInboxNowRef();
    }, 120);
    inboxBroadcastTimer.unref?.();
  };

  let scheduleStatusBroadcastRef = () => {};

  const recentPermissionBroadcasts = new Map();
  const broadcastPermissionSse = (ev) => {
    if (!ev || typeof ev !== "object") return;
    const evType = String(ev.type || "");
    if (
      evType !== "permission_requested" &&
      evType !== "permission_decided" &&
      evType !== "permission_cancelled" &&
      evType !== "permission_timeout"
    ) {
      return;
    }
    const reqKey = String(ev.reqId || ev.request?.id || ev.result?.id || "");
    const dedupeKey = `${evType}:${String(ev.chatId || "")}:${reqKey}`;
    const now = Date.now();
    const prevTs = recentPermissionBroadcasts.get(dedupeKey) || 0;
    if (reqKey && now - prevTs < 500) return;
    recentPermissionBroadcasts.set(dedupeKey, now);
    if (recentPermissionBroadcasts.size > 64) {
      const oldest = recentPermissionBroadcasts.keys().next().value;
      if (oldest) recentPermissionBroadcasts.delete(oldest);
    }
    const getChatTitleForNotify = (chatId, fallback = "") => {
      const fb = String(fallback || "").trim();
      if (fb) return fb;
      if (!chatId) return "";
      try {
        if (typeof collabChats?._getRawChat === "function") {
          return String(collabChats._getRawChat(chatId)?.title || "").trim();
        }
        return String(collabChats?.getChat?.(chatId)?.title || "").trim();
      } catch {
        return "";
      }
    };
    if (evType === "permission_requested" && ev.request?.id) {
      const reqRecord = ev.request;
      const reqChatId = String(ev.chatId || reqRecord.chatId || "").trim();
      const risk = String(reqRecord.riskLevel || reqRecord.risk || "high").trim().toLowerCase();
      const isHighRisk = risk === "critical" || risk === "high";
      notifyDesktop({
        title: `${isHighRisk ? "高危操作待审批" : "工具权限待确认"} (${reqRecord.memberLabel || "助手"})`,
        subtitle: getChatTitleForNotify(reqChatId, ev.chatTitle),
        body: reqRecord.summary || reqRecord.reason || "等待人工确认",
        chatId: reqChatId,
        itemId: `perm:${reqRecord.id}`,
      });
    }
    try {
      const hookEvent = evType === "permission_requested" ? "session.request.opened" : "session.request.closed";
      const reqRec = ev.request || {};
      standardHooks.emitEvent(hookEvent, {
        chatId: String(ev.chatId || reqRec.chatId || ""),
        requestId: reqKey,
        type: evType,
        memberId: reqRec.memberId || "",
        memberLabel: reqRec.memberLabel || "",
        risk: reqRec.riskLevel || reqRec.risk || "",
        decision: ev.decision || ev.result?.decision || "",
        reason: ev.reason || "",
      });
    } catch {}
    chatsRev++;
    permRev++;
    recordSyncChange(evType, { chatId: String(ev.chatId || ""), requestId: reqKey });
    broadcastSse(evType, ev);
    scheduleInboxBroadcast();
    scheduleStatusBroadcastRef();
  };

  const permissionGuard =
    options.permissionGuard ||
    new PermissionGuard({
      onEvent: (ev) => {
        broadcastPermissionSse(ev);
      },
    });

  const checkpointManager =
    options.checkpointManager ||
    new CheckpointManager({
      stateDir: stateDirPath,
    });

  const sseDeltaBus =
    options.sseDeltaBus ||
    new SseDeltaBus({
      coalesceWindowMs: rawConfig.sse?.coalesceWindowMs ?? 32,
      softBackpressureBytes: rawConfig.sse?.softBackpressureBytes ?? SSE_SOFT_BACKPRESSURE_BYTES,
      maxBackpressureBytes: rawConfig.sse?.maxBackpressureBytes ?? SSE_MAX_BACKPRESSURE_BYTES,
      backpressureGraceMs: rawConfig.sse?.backpressureGraceMs ?? SSE_BACKPRESSURE_GRACE_MS,
      logger,
    });
  sseDeltaBusRef = sseDeltaBus;
  sseBackpressureFallback = createSseBackpressureController({
    softBytes: sseDeltaBus.softBackpressureBytes ?? SSE_SOFT_BACKPRESSURE_BYTES,
    hardBytes: sseDeltaBus.maxBackpressureBytes ?? SSE_MAX_BACKPRESSURE_BYTES,
    graceMs: sseDeltaBus.backpressureGraceMs ?? SSE_BACKPRESSURE_GRACE_MS,
    logger,
    tag: "admin-sse",
  });

  const toChatSummaryForDelta = (chat, explicitSummary = null) => {
    if (explicitSummary && typeof explicitSummary === "object") {
      return {
        ...explicitSummary,
        _summary: true,
        timeline: [],
        timelineCount:
          explicitSummary.timelineCount !== undefined
            ? explicitSummary.timelineCount
            : Array.isArray(chat?.timeline)
              ? chat.timeline.length
              : 0,
      };
    }
    if (!chat || typeof chat !== "object") return null;
    const {
      timeline: _timeline,
      resources: _resources,
      questionHistory: _questionHistory,
      ...rest
    } = chat;
    return {
      ...rest,
      _summary: true,
      timeline: [],
      timelineCount: Array.isArray(chat.timeline) ? chat.timeline.length : Number(chat.timelineCount || 0),
    };
  };

  let perfRoutesRef = null;
  const broadcastChatCreated = (chat, explicitSummary = null) => perfRoutesRef.broadcastChatCreated(chat, explicitSummary);
  const stripChatMetaForDelta = (chat) => {
    if (!chat || typeof chat !== "object") return null;
    const { id: _id, timeline: _timeline, _summary: _omitSummary, timelineCount: _omitTimelineCount, checkpointsCount: _omitCheckpointsCount, ...rest } = chat;
    return rest;
  };
  const broadcastChatUpdated = (chatOrEvent, opts = {}) => perfRoutesRef.broadcastChatUpdated(chatOrEvent, opts);

  const perfMetrics =
    options.perfMetrics ||
    new PerfMetricsCollector({
      capacity: rawConfig.perf?.metricsCapacity ?? 200,
    });

  const asyncCheckpointScheduler =
    options.asyncCheckpointScheduler ||
    new AsyncCheckpointScheduler({
      dirtyCacheTtlMs: rawConfig.checkpoint?.dirtyCacheTtlMs ?? 1000,
      skipWhenClean: rawConfig.checkpoint?.skipWhenClean !== false,
      logger,
    });

  const terminalManager =
    options.terminalManager ||
    new TerminalManager({
      ...(options.terminalOptions || {}),
    });
  const unsubTerminalEvents =
    typeof terminalManager.onEvent === "function"
      ? terminalManager.onEvent((ev) => {
          if (!ev || typeof ev !== "object") return;
          if (ev.type === "terminal_output" || ev.type === "terminal_exit") {
            broadcastSse(ev.type, ev);
          }
        })
      : () => {};

  const automationStore =
    options.automationStore ||
    new AutomationStore({
      filePath: path.join(stateDirPath, "automations.json"),
      logger,
    });

  const extensionsManager =
    options.extensionsManager ||
    new ExtensionsManager({
      stateDir: stateDirPath,
      ...(options.extensionsHomeDir ? { homeDir: options.extensionsHomeDir } : {}),
      logger,
    });

  const detectProvidersFn =
    typeof options.detectAvailableProviders === "function"
      ? options.detectAvailableProviders
      : detectAvailableProviders;

  const collabChats =
    options.collabChats ||
    new CollabChatManager({
      rootDir,
      codeDir,
      statePath: rawConfig.collab?.statePath || "state/chats.json",
      config: rawConfig.collab || rawConfig.orchestrator || {},
      agentConfig: rawConfig.agent || {},
      mrReviewConfig: rawConfig.mrReview || {},
      previewConfig: initialPreviewConfig,
      memoryConfig: initialMemoryConfig,
      providersConfig: rawConfig.providers || null,
      memoryStore,
      memoryDistiller,
      workspaceStore,
      automationStore,
      permissionGuard,
      checkpointManager,
      asyncCheckpointScheduler,
      perfMetrics,
      usageLedger,
      quotaCollector,
      standardHooks,
      deliveryJournal,
      ...(sessionPoolManager ? { sessionPoolManager } : {}),
      pluginHost,
      sessionFactory: options.chatSessionFactory || options.orchestratorSessionFactory,
      logger,
    });

  const initialVoiceConfig = normalizeVoiceConfig(rawConfig.voice || {});
  const voiceRefiner =
    options.voiceRefiner ||
    new VoiceRefiner({
      config: initialVoiceConfig,
      agentConfig: rawConfig.agent || {},
      providersConfig: rawConfig.providers || null,
      routingConfig: rawConfig.conversationRouting || {},
      triageConfig: rawConfig.pinnedGroupTriage || {},
      memoryConfig: rawConfig.memory || {},
      getFullConfig: () => rawConfig,
      chatStore: collabChats?.chatStore || null,
      getChat: (cid) => collabChats?.getRawChat?.(cid) || collabChats?.chatStore?.readChatFile?.(cid) || null,
      getEffectiveCwd: (chat) => collabChats?.getEffectiveCwd?.(chat) || "",
      workspaceStore,
      runRefineLlm: options.runVoiceRefineLlm || null,
      execAgy: options.execVoiceRefineAgy || options.execVoiceAgy || null,
      env: buildAugmentedCommandEnv(),
      logger,
    });

  const lockedUseManager =
    options.lockedUseManager ||
    new LockedUseManager({
      config: rawConfig.lockedUse || {},
      repoRoot: codeDir,
      dataDir: rootDir,
      stateDir: options.lockedUseStateDir || stateDirPath,
      markerPath: options.lockedUseMarkerPath || "",
      fallbackSystemLockFn: options.lockedUseFallbackSystemLock || null,
      checkScreenLockedFn: options.lockedUseCheckScreenLocked || null,
      nativeDisconnectRelockGraceMs: options.lockedUseNativeDisconnectRelockGraceMs,
      runPreflightFn: options.runLockedUsePreflight || null,
      platform: options.lockedUsePlatform || process.platform,
      now: options.now,
      logger,
      commandTimeoutMs: options.lockedUseCommandTimeoutMs,
      onStatusChange: (status) => {
        broadcastSse("locked_use_updated", status);
        scheduleStatusBroadcastRef();
      },
    });

  const REMOTE_BROWSER_CMD_LEASE_ID = "remote_browser_cmd";
  const REMOTE_BROWSER_STREAM_LEASE_ID = "remote_browser_stream";
  const remoteBrowserCmdIdleMs = Math.max(
    50,
    Number(options.remoteBrowserLockedUseIdleMs) || 30_000,
  );
  let remoteBrowserCmdIdleTimer = null;

  const clearRemoteBrowserCmdIdleTimer = () => {
    if (remoteBrowserCmdIdleTimer) {
      clearTimeout(remoteBrowserCmdIdleTimer);
      remoteBrowserCmdIdleTimer = null;
    }
  };

  const scheduleRemoteBrowserCmdLeaseRelease = () => {
    clearRemoteBrowserCmdIdleTimer();
    remoteBrowserCmdIdleTimer = setTimeout(() => {
      remoteBrowserCmdIdleTimer = null;
      lockedUseManager
        .releaseLease(REMOTE_BROWSER_CMD_LEASE_ID, { reason: "remote_browser_idle" })
        .catch(() => {});
    }, remoteBrowserCmdIdleMs);
    remoteBrowserCmdIdleTimer.unref?.();
  };

  const ensureRemoteBrowserLockedUseLease = async (reason = "remote_browser_command") => {
    const luCfg = lockedUseManager.getConfig();
    if (!luCfg.enabled || !luCfg.autoUnlockForRemoteBrowser) return null;
    if (
      browserStreamWsServer?.isAutoUnlockSuppressed?.() ||
      lockedUseManager.isInHumanTakeoverCooldown?.()
    ) {
      return null;
    }
    const ds = browserStreamWsServer?.getNativeDisplayState?.();
    const luStatus = lockedUseManager.getStatus();
    const hasExisting = luStatus.activeLeases.some(
      (l) => l.leaseId === REMOTE_BROWSER_CMD_LEASE_ID,
    );
    if (
      !hasExisting &&
      ds?.screenLocked !== true &&
      ds?.lockedUseActive !== true &&
      luStatus.lockedUseActive !== true
    ) {
      return null;
    }
    const acq = await lockedUseManager.acquireLease({
      leaseId: REMOTE_BROWSER_CMD_LEASE_ID,
      source: "remote_browser",
      reason,
      ttlMinutes: luCfg.idleRelockMinutes,
    });
    if (acq.ok && acq.leased !== false) {
      scheduleRemoteBrowserCmdLeaseRelease();
    }
    return acq;
  };

  const syncRemoteBrowserStreamLease = async ({
    active,
    chatId = "",
    reason = "",
    relockReason = "",
  } = {}) => {
    if (!active) {
      if (reason === "lock_mac") {
        clearRemoteBrowserCmdIdleTimer();
        const cooldownReason =
          typeof relockReason === "string" && relockReason.trim()
            ? relockReason.trim()
            : "lock_mac";
        lockedUseManager.activateHumanTakeoverCooldown?.(cooldownReason);
        await Promise.all([
          lockedUseManager
            .releaseLease(REMOTE_BROWSER_STREAM_LEASE_ID, { reason: "lock_mac" })
            .catch(() => {}),
          lockedUseManager
            .releaseLease(REMOTE_BROWSER_CMD_LEASE_ID, { reason: "lock_mac" })
            .catch(() => {}),
        ]);
        return;
      }
      await lockedUseManager
        .releaseLease(REMOTE_BROWSER_STREAM_LEASE_ID, {
          reason: reason || "remote_browser_stream_closed",
        })
        .catch(() => {});
      return;
    }
    const luCfg = lockedUseManager.getConfig();
    if (!luCfg.enabled || !luCfg.autoUnlockForRemoteBrowser) return;
    if (
      browserStreamWsServer?.isAutoUnlockSuppressed?.() ||
      lockedUseManager.isInHumanTakeoverCooldown?.()
    ) {
      return;
    }
    const ds = browserStreamWsServer?.getNativeDisplayState?.();
    const luStatus = lockedUseManager.getStatus();
    const hasExisting = luStatus.activeLeases.some(
      (l) => l.leaseId === REMOTE_BROWSER_STREAM_LEASE_ID,
    );
    if (
      !hasExisting &&
      ds?.screenLocked !== true &&
      ds?.lockedUseActive !== true &&
      luStatus.lockedUseActive !== true
    ) {
      return;
    }
    await lockedUseManager
      .acquireLease({
        leaseId: REMOTE_BROWSER_STREAM_LEASE_ID,
        source: "remote_browser",
        reason: `远程画面流: ${chatId || "browser"}`,
      })
      .catch(() => {});
  };

  const executeAutomationTask = async (task, ctx = {}) => {
    let automationLeaseId = "";
    const luCfg = lockedUseManager.getConfig();
    const ds = browserStreamWsServer?.getNativeDisplayState?.();
    if (
      luCfg.enabled &&
      luCfg.autoUnlockForAutomations &&
      ds?.screenLocked === true &&
      !lockedUseManager.isInHumanTakeoverCooldown?.() &&
      !browserStreamWsServer?.isAutoUnlockSuppressed?.()
    ) {
      const acq = await lockedUseManager
        .acquireLease({
          source: "automation",
          reason: `定时任务: ${task?.name || task?.id || "自动化任务"}`,
        })
        .catch(() => ({ ok: false }));
      if (acq?.ok && acq.leased !== false && acq.leaseId) {
        automationLeaseId = acq.leaseId;
      }
    }
    try {
      if (typeof options.executeAutomationTask === "function") {
        return await options.executeAutomationTask(task, ctx);
      }
      if (typeof collabChats.runAutomationTask === "function") {
        return await collabChats.runAutomationTask(task, ctx);
      }
      const created = collabChats.createChat({
        title: `[定时] ${task?.name || "自动化任务"}`,
        workspaceId: task?.workspaceId || "",
        defaultCwd: task?.cwd || "",
        initialPrompt: task?.prompt || "",
        moderatorModel: task?.model || "",
        moderatorEffort: task?.effort || "",
        permissionMode: task?.permissionMode || "",
      });
      return {
        ok: true,
        chatId: created?.id || "",
        summary: `已创建自动化执行对话: ${created?.title || created?.id || ""}`,
      };
    } finally {
      if (automationLeaseId) {
        await lockedUseManager
          .releaseLease(automationLeaseId, { reason: "automation_finished" })
          .catch(() => {});
      }
    }
  };

  const automationRunner =
    options.automationRunner ||
    new AutomationRunner({
      store: automationStore,
      executeTask: executeAutomationTask,
      logger,
      onEvent: (ev) => {
        if (!ev || typeof ev !== "object") return;
        const evType = String(ev.type || "automation_updated");
        if (
          evType === "automation_updated" ||
          evType === "automation_run_started" ||
          evType === "automation_run_finished"
        ) {
          autoRev++;
          broadcastSse(evType, ev);
          if (evType === "automation_run_finished") {
            scheduleInboxBroadcast();
          }
          scheduleStatusBroadcastRef();
        }
      },
    });

  const inboxAggregator =
    options.inboxAggregator ||
    new InboxAggregator({
      storagePath: path.join(stateDirPath, "inbox-state.json"),
      getChats: () =>
        typeof collabChats.getRawActiveChatsForInbox === "function"
          ? collabChats.getRawActiveChatsForInbox()
          : collabChats.listChats({ includeArchived: false, includeTimeline: false }),
      getPendingApprovals: () => (typeof permissionGuard.listAllPending === "function" ? permissionGuard.listAllPending() : []),
      getRecentAutomationRuns: () => (typeof automationStore.listRuns === "function" ? automationStore.listRuns("", { limit: 50 }) : []),
      getRevision: () => `${chatsRev}:${inboxRev}:${mrRev}:${permRev}:${autoRev}`,
      cacheTtlMs: 1000,
      logger,
    });

  const emitInboxNow = (precomputedSnapshot = null) => {
    if (inboxBroadcastTimer) {
      clearTimeout(inboxBroadcastTimer);
      inboxBroadcastTimer = null;
    }
    if (sseClients.size === 0) return;
    try {
      const snapshot = precomputedSnapshot || inboxAggregator.buildSnapshot();
      recordSyncChange("inbox_updated", { itemCount: Array.isArray(snapshot?.items) ? snapshot.items.length : 0 });
      broadcastSse("inbox_updated", snapshot);
    } catch (err) {
      logger.warn(`[admin] inbox broadcast failed: ${err.message}`);
    }
  };
  emitInboxNowRef = emitInboxNow;

  const perfRoutes = createAdminPerfRoutes({
    uiDir, mode: profile.isDev ? "dev" : "release", collabChats, sseDeltaBus, sseClients,
    getChatsRev: () => chatsRev, recordSyncChange, broadcastSse, toChatSummaryForDelta, stripChatMetaForDelta, sendJson,
  });
  perfRoutesRef = perfRoutes;

  const localMcpSocket =
    options.localMcpSocket ||
    new LocalMcpSocketServer({
      dataDir: rootDir,
      deliveryJournal,
      logger,
      handlers: {
        listChats: async ({ includeArchived = true, limit, query = "", scope = "full", activeChatId = "" } = {}) => {
          let list = collabChats.listChats({ includeArchived, includeTimeline: scope !== "list" });
          if (query) {
            const q = query.toLowerCase();
            list = list.filter((c) => String(c.id || "").toLowerCase().includes(q) || String(c.title || "").toLowerCase().includes(q));
          }
          if (limit) list = list.slice(0, limit);
          return scope === "full" ? list : projectChatListForScope(list, { scope, activeChatId });
        },
        getChat: async ({ chatId, includeMessages = true, messageLimit } = {}) => {
          const chat = collabChats.getChat(chatId);
          if (!chat) throw Object.assign(new Error(`Chat not found: ${chatId}`), { code: "CHAT_NOT_FOUND", statusCode: 404 });
          if (!includeMessages) return { ...chat, timeline: [], timelineCount: Array.isArray(chat.timeline) ? chat.timeline.length : 0 };
          if (messageLimit && Array.isArray(chat.timeline)) return { ...chat, timeline: chat.timeline.slice(-messageLimit) };
          return chat;
        },
        getUsageSummary: async ({ window = "24h", chatId = "", provider = "", groupBy = "" } = {}) =>
          chatId
            ? usageLedger.queryChatDetail(chatId)
            : usageLedger.querySummary({ range: window, provider, bucket: groupBy === "day" ? "day" : "" }),
        getQuotaStatus: async ({ provider = "" } = {}) => {
          const snap = quotaCollector.getSnapshot();
          return provider ? { ...snap, providers: (snap.providers || []).filter((p) => p.id === provider.toLowerCase()) } : snap;
        },
        listInbox: async ({ limit, chatId = "", types } = {}) => {
          const snap = inboxAggregator.buildSnapshot();
          let items = Array.isArray(snap.items) ? snap.items : [];
          if (chatId) items = items.filter((i) => i.chatId === chatId);
          if (Array.isArray(types) && types.length > 0) {
            const allowed = new Set(types);
            items = items.filter((i) => allowed.has(i.type));
          }
          return { ...snap, items: limit ? items.slice(0, limit) : items };
        },
        sendMessage: async ({ chatId, text, requestId, delivery = "queue", targetMemberId, sender } = {}) => {
          const res = await collabChats.sendOwnerMessage(chatId, text, {
            delivery,
            interrupt: delivery === "steer",
            ...(requestId ? { requestId } : {}),
            ...(targetMemberId ? { targetMemberId } : {}),
            ...(sender ? { sender } : {}),
          });
          return { accepted: true, ...res };
        },
        getLockedUseStatus: async () => {
          const res = executeAgentLockedUseStatus({ lockedUseManager });
          if (!res.ok) throw Object.assign(new Error(res.error || "Locked Use unavailable"), { code: res.code, statusCode: res.statusCode });
          return { ok: true, ...res.status };
        },
        acquireLockedUse: async ({ chatId, memberId, reason, ttlMinutes } = {}) => {
          const res = await executeAgentLockedUseAcquire({
            lockedUseManager, collabChats, getBrowserStreamWsServer: () => browserStreamWsServer,
            chatId, memberId, reason, ttlMinutes,
          });
          if (!res.ok) {
            throw Object.assign(new Error(res.error || "Locked Use acquire failed"), {
              code: res.code,
              statusCode: res.statusCode,
              ...(res.cooldownUntil !== undefined ? { cooldownUntil: res.cooldownUntil } : {}),
              ...(res.cooldownRemainingMs !== undefined ? { cooldownRemainingMs: res.cooldownRemainingMs } : {}),
              ...(res.cooldownReason !== undefined ? { cooldownReason: res.cooldownReason } : {}),
              ...(res.cooldown !== undefined ? { cooldown: res.cooldown } : {}),
            });
          }
          const { statusCode: _sc, ...payload } = res;
          return payload;
        },
        releaseLockedUse: async ({ chatId, memberId, leaseId, reason } = {}) => {
          const res = await executeAgentLockedUseRelease({
            lockedUseManager, chatId, memberId, leaseId, reason,
          });
          if (!res.ok) throw Object.assign(new Error(res.error || "Locked Use release failed"), { code: res.code, statusCode: res.statusCode });
          const { statusCode: _sc, ...payload } = res;
          return payload;
        },
      },
    });

  let browserWatcher = null;
  let browserQrExtractor = null;
  const browserBridge =
    options.browserBridge ||
    new BrowserBridge({
      broadcastSse,
      getClientCount: () => sseClients.size,
      broadcastNativeSse,
      getNativeClientCount: () => nativeBrowserClients.size,
      logger,
      onEvent: (type, payload = {}) => {
        if (type === "browser_telemetry") {
          chatsRev++;
          broadcastSse("browser_telemetry", payload);
          browserWatcher?.handleTelemetryEvent?.(payload);
          browserQrExtractor?.handleTelemetryEvent?.(payload);
        } else if (type === "browser_command") {
          browserWatcher?.notifyAgentBrowserMutation?.(payload.chatId, payload);
        } else if (type === "browser_tab_closed") {
          browserWatcher?.handleTabClosed?.(payload.chatId, payload.tabId, payload.target);
          browserQrExtractor?.handleTabClosed?.(payload.chatId, payload.tabId, payload.target);
        }
      },
    });

  const getAdminBaseUrl = () =>
    `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${actualListeningPort}`;

  const resourceManager =
    options.resourceManager ||
    new ResourceManager({
      rootDir,
      logger,
      domainSuffix: initialPreviewConfig.domainSuffix,
      portlessEnabled:
        options.portlessEnabled !== undefined ? Boolean(options.portlessEnabled) : initialPreviewConfig.usePortless,
      portlessRunner: options.portlessRunner,
      repoCommands: initialPreviewConfig.repoCommands,
      onEvent: (type, payload = {}) => {
        if (type === "preview_server") {
          broadcastSse("preview_server", payload);
          const isPureLog =
            payload?.action === "log" || payload?.event === "log" || payload?.kind === "log" || payload?.type === "log";
          if (!isPureLog && payload?.chatId) {
            chatsRev++;
            const formatted = collabChats.getChat(payload.chatId);
            if (formatted) {
              if (typeof collabChats.persistChatById === "function") {
                collabChats.persistChatById(payload.chatId);
              } else {
                collabChats._persistState?.();
              }
              sseDeltaBus.emitChatMetaDelta({
                chatId: payload.chatId,
                patch: {
                  previewServers: formatted.previewServers,
                  resourceSummary: formatted.resourceSummary,
                  resources: formatted.resources,
                },
                updatedAt: formatted.updatedAt,
              });
              broadcastChatUpdated(formatted, { legacyOnly: true });
            }
          }
          return;
        }
        if (type === "resource_updated") {
          broadcastSse("resource_updated", payload);
          if (payload?.chatId) {
            chatsRev++;
            const formatted = collabChats.getChat(payload.chatId);
            if (formatted) {
              if (typeof collabChats.persistChatById === "function") {
                collabChats.persistChatById(payload.chatId);
              } else {
                collabChats._persistState?.();
              }
              sseDeltaBus.emitChatMetaDelta({
                chatId: payload.chatId,
                patch: {
                  resources: formatted.resources,
                  resourceSummary: formatted.resourceSummary,
                  previewServers: formatted.previewServers,
                },
                updatedAt: formatted.updatedAt,
              });
              broadcastChatUpdated(formatted, { legacyOnly: true });
            }
          }
        }
      },
    });

  const resolveLogicalPreviewUrl = (rawUrl, chatId = "") => {
    const clean = String(rawUrl || "").trim();
    if (!clean) return "";
    const browserProxyLogical = resolveBrowserProxyLogicalUrl(clean);
    if (browserProxyLogical) return browserProxyLogical;
    let parsed;
    try {
      parsed = clean.startsWith("/") ? new URL(clean, "http://127.0.0.1") : new URL(clean);
    } catch {
      return clean;
    }
    const match = parsed.pathname.match(/^\/api\/preview-proxy\/([^/]+)(\/.*)?$/);
    if (!match) return clean;
    let serverId = "";
    try {
      serverId = decodeURIComponent(match[1]);
    } catch {
      serverId = match[1];
    }
    if (!serverId) return clean;

    let srv = resourceManager?.getPreviewServer?.(serverId) || null;
    if (!srv && chatId && typeof resourceManager?.listPreviewServers === "function") {
      srv = resourceManager.listPreviewServers(chatId).find((s) => s && s.id === serverId) || null;
    }
    if (!srv) return clean;

    const domainStr = String(srv.domain || "").trim();
    const domainUrl = domainStr
      ? /^https?:\/\//i.test(domainStr)
        ? domainStr
        : `https://${domainStr}`
      : "";
    const baseCandidate =
      String(srv.previewUrl || "").trim() ||
      domainUrl ||
      String(srv.url || "").trim() ||
      String(srv.localUrl || "").trim() ||
      (srv.port ? `http://127.0.0.1:${srv.port}` : "");
    if (!baseCandidate) return clean;

    try {
      const baseUrl = new URL(baseCandidate);
      const suffixPath = match[2] || "/";
      return `${baseUrl.origin}${suffixPath}${parsed.search || ""}${parsed.hash || ""}`;
    } catch {
      return clean;
    }
  };

  browserWatcher =
    options.browserWatcher ||
    new BrowserWatcherManager({
      browserBridge,
      resolveLogicalUrl: resolveLogicalPreviewUrl,
      isMemberBusy: (chatId, memberId) => Boolean(collabChats?.isMemberBusy?.(chatId, memberId)),
      onEvent: (type, payload = {}) => {
        if (type === "browser_watch_updated") {
          chatsRev++;
          broadcastSse("browser_watch_updated", payload);
          browserQrExtractor?.handleWatchUpdated?.(payload);
        }
      },
      onTrigger: async (watch, matchInfo) => {
        await collabChats?.handleBrowserWatchTriggered?.(watch, matchInfo);
      },
      onTimeout: (watch) => {
        collabChats?.handleBrowserWatchTimeout?.(watch);
      },
      logger,
    });

  browserQrExtractor =
    options.browserQrExtractor ||
    new BrowserQrCoordinator({
      browserBridge,
      resourceManager,
      getChat: (cid) => collabChats?.getRawChat?.(cid) || null,
      resolveLogicalUrl: resolveLogicalPreviewUrl,
      persistChat: (cid) => (typeof collabChats?.persistChatById === "function" ? collabChats.persistChatById(cid) : collabChats?._persistState?.()),
      onEvent: (type, payload = {}) => {
        if (type === "browser_qr_updated") {
          chatsRev++;
          broadcastSse("browser_qr_updated", payload);
        }
      },
      logger,
    });

  const syncSessionTitlesFromBindings = (bindings = []) => {
    for (const b of Array.isArray(bindings) ? bindings : []) {
      const sid = String(b?.sessionId || (b?.groupId ? `4_${b.groupId}` : "")).trim();
      const title = String(b?.groupName || b?.sessionTitle || b?.title || "").trim();
      if (sid && title && title !== sid) {
        sessionTitleMap.set(sid, title);
      }
    }
  };

  const bindChannelAdapterListeners = () => {
    const channelsMap = typeof bridge.getChannelsMap === "function" ? bridge.getChannelsMap() : null;
    if (!channelsMap) return;
    for (const adapter of channelsMap.values()) {
      if (!adapter || typeof adapter !== "object") continue;
      if (typeof adapter.on === "function" && !adapter.__wbAdminBound) {
        adapter.__wbAdminBound = true;
        adapter.on("bindings", (bindings) => {
          syncSessionTitlesFromBindings(bindings);
          auditRev++;
        });
      }
      if (typeof adapter.getAllBindings === "function") {
        syncSessionTitlesFromBindings(adapter.getAllBindings() || []);
      }
    }
  };
  bindChannelAdapterListeners();

  const findChannelBindingForSession = (sessionId) => {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const channelsMap = typeof bridge.getChannelsMap === "function" ? bridge.getChannelsMap() : null;
    if (!channelsMap) return null;
    for (const [channelId, adapter] of channelsMap.entries()) {
      if (typeof adapter?.findBindingBySessionId === "function") {
        const binding = adapter.findBindingBySessionId(sid);
        if (binding) return { channelId, adapter, binding };
      }
    }
    return null;
  };

  const enrichSessionTitle = (sessionId) =>
    resolveEnrichedSessionTitle({ sessionId, sessionTitleMap, bridge, findChannelBindingForSession });
  const titleSyncController = createPrimaryTitleSyncController({
    bridge,
    sessionTitleMap,
    logger,
    onTitlesSynced: (count) => {
      auditRev++;
      broadcastSse("autoreply_refresh", { reason: "titles_synced", count });
    },
  });
  const refreshChannelSessions = (limit = 100) => titleSyncController.refreshChannelSessions(limit);

  const formatAuditForUi = (entry) => {
    if (!entry) return null;
    return {
      ...entry,
      sessionTitle: enrichSessionTitle(entry.sessionId),
    };
  };

  const filterPluginRedundantAuditEntries = (entries) => {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const channelsMap = typeof bridge.getChannelsMap === "function" ? bridge.getChannelsMap() : null;
    if (!channelsMap || channelsMap.size === 0) return entries;
    const filters = [];
    for (const adapter of channelsMap.values()) {
      if (typeof adapter?.shouldFilterAuditEntry === "function") {
        filters.push(adapter);
      }
    }
    if (filters.length === 0) return entries;
    return entries.filter((entry) => !filters.some((adapter) => {
      try {
        return Boolean(adapter.shouldFilterAuditEntry(entry, entries));
      } catch {
        return false;
      }
    }));
  };

  const getFilteredAuditEntriesForUi = ({
    limit = 200,
    status = "",
    sessionId = "",
    search = "",
    allEntries = null,
  } = {}) => {
    const hasFilter = Boolean(status || sessionId || search);
    const matched = Array.isArray(allEntries)
      ? hasFilter
        ? bridge.getAuditEntries({ limit: Number.MAX_SAFE_INTEGER, status, sessionId, search })
        : allEntries
      : bridge.getAuditEntries({
          limit: Number.MAX_SAFE_INTEGER,
          ...(status ? { status } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(search ? { search } : {}),
        });
    const cleaned = filterPluginRedundantAuditEntries(matched);
    const cap = Number.isFinite(limit) && limit >= 0 ? limit : 200;
    return cleaned.slice(0, cap).map(formatAuditForUi);
  };

  const getSessionCooldownInfo = (sessionId) => {
    if (!sessionId) return { humanCooldownActive: false, humanCooldownRemainingMs: 0 };
    const runner = bridge.agentRunner;
    const rawSessions = runner?.store?.state?.sessions || runner?.stateStore?.state?.sessions;
    const s = rawSessions ? rawSessions[sessionId] : runner?.getThreadsSnapshot?.()?.[sessionId];
    if (!s || typeof s !== "object") return { humanCooldownActive: false, humanCooldownRemainingMs: 0 };
    const hg = rawConfig.humanMessageGuard || {};
    const isGroup = sessionId.startsWith("4_") || sessionId.startsWith("2_");
    const cooldownMs = (isGroup ? (hg.groupCooldownMinutes ?? 5) : (hg.dmCooldownMinutes ?? 15)) * 60 * 1000;
    const lastHumanMessageAt = Number(s.lastHumanMessageAt || 0);
    const lastAgentReplyAt = Number(s.lastAgentReplyAt || 0);
    const lastHumanDelegatedAt = Number(s.lastHumanDelegatedAt || 0);
    const humanDominant =
      lastHumanMessageAt > lastAgentReplyAt && lastHumanMessageAt > lastHumanDelegatedAt;
    const remaining =
      humanDominant && cooldownMs > 0 ? Math.max(0, cooldownMs - (Date.now() - lastHumanMessageAt)) : 0;
    return {
      humanCooldownActive: remaining > 0,
      humanCooldownRemainingMs: remaining,
    };
  };

  const buildThreadsPayload = () => {
    const snapshot = bridge.agentRunner?.getThreadsSnapshot?.() || {};
    const hg = rawConfig.humanMessageGuard || {};
    const dmCooldownMs = (hg.dmCooldownMinutes ?? 15) * 60 * 1000;
    const groupCooldownMs = (hg.groupCooldownMinutes ?? 5) * 60 * 1000;
    const now = Date.now();

    return Object.values(snapshot)
      .map((s) => {
        const isGroup = s.sessionId.startsWith("4_") || s.sessionId.startsWith("2_");
        const cooldownMs = isGroup ? groupCooldownMs : dmCooldownMs;
        const humanDominant =
          s.lastHumanMessageAt > s.lastAgentReplyAt && s.lastHumanMessageAt > s.lastHumanDelegatedAt;
        const cooldownRemainingMs =
          humanDominant && cooldownMs > 0 ? Math.max(0, cooldownMs - (now - s.lastHumanMessageAt)) : 0;

        return {
          ...s,
          chatType: isGroup ? "group" : "dm",
          sessionTitle: enrichSessionTitle(s.sessionId),
          humanCooldownActive: cooldownRemainingMs > 0,
          humanCooldownRemainingMs: cooldownRemainingMs,
        };
      })
      .sort((a, b) => {
        const ta = Math.max(a.lastAgentReplyAt, a.lastHumanMessageAt, a.conversations?.[0]?.lastActiveAt || 0);
        const tb = Math.max(b.lastAgentReplyAt, b.lastHumanMessageAt, b.conversations?.[0]?.lastActiveAt || 0);
        return tb - ta;
      });
  };

  let autoReplyCache = null; // { rev, builtAt, auditLimit, chats }

  const buildAutoReplyChatsPayload = ({ auditLimit = 300, auditNewestFirst: preloadedAudit = null } = {}) => {
    const now = Date.now();
    if (
      !Array.isArray(preloadedAudit) &&
      autoReplyCache &&
      autoReplyCache.rev === auditRev &&
      autoReplyCache.auditLimit === auditLimit &&
      now - autoReplyCache.builtAt < 1000
    ) {
      titleSyncController.maybeSyncTitlesForChats(autoReplyCache.chats);
      return autoReplyCache.chats;
    }

    const threads = buildThreadsPayload();
    const auditNewestFirst = Array.isArray(preloadedAudit)
      ? filterPluginRedundantAuditEntries(preloadedAudit)
      : getFilteredAuditEntriesForUi({ limit: auditLimit });
    const result = buildAutoReplyChatsList({
      threads,
      auditNewestFirst,
      bridge,
      sessionTitleMap,
      findChannelBindingForSession,
      enrichSessionTitle,
    });
    titleSyncController.maybeSyncTitlesForChats(result);

    if (!Array.isArray(preloadedAudit)) {
      autoReplyCache = { rev: auditRev, builtAt: now, auditLimit, chats: result };
    }
    return result;
  };

  const getRuntimeInfo = () => ({
    mode: profile.mode,
    isDev: profile.isDev,
    label: profile.label,
    host,
    port: actualListeningPort,
    tunnelPort: actualTunnelPort,
    tlsPort: actualTlsPort,
    remoteAccessEnabled: Boolean(rawConfig.remoteAccess?.enabled),
    pid: process.pid,
    codeDir,
    dataDir: rootDir,
    configPath,
    bundled: profile.bundled,
    version: profile.version,
    buildTime: profile.buildTime,
    autoStartBridge,
  });

  const buildRemoteInfoPayload = (currentSessionId = null) => {
    const cfg = normalizeRemoteCfg(rawConfig.remoteAccess);
    const desiredHost = cfg.enabled ? cfg.host || DEFAULT_ADMIN_HOST : DEFAULT_ADMIN_HOST;
    const desiredTunnelPort = cfg.enabled && cfg.tunnelPort > 0 ? cfg.tunnelPort : 0;
    const tunnelNeedsRestart =
      options.tunnelBindPort !== undefined
        ? (desiredTunnelPort > 0) !== (actualTunnelPort > 0)
        : desiredTunnelPort !== actualTunnelPort;
    const tlsNeedsRestart = Boolean(cfg.tls.enabled) !== Boolean(tlsServer);
    const needsRestart = desiredHost !== host || tunnelNeedsRestart || tlsNeedsRestart;
    return {
      ok: true,
      enabled: cfg.enabled,
      host: cfg.host,
      activeListeningHost: host,
      port: actualListeningPort,
      tunnelPort: cfg.tunnelPort,
      activeTunnelPort: actualTunnelPort,
      publicBaseUrl: cfg.publicBaseUrl,
      needsRestart,
      hasPassword: Boolean(cfg.passwordHash),
      allowLoopbackBypass: cfg.allowLoopbackBypass,
      sessionTtlDays: cfg.sessionTtlDays,
      tls: {
        enabled: cfg.tls.enabled,
        port: cfg.tls.port,
        certPath: cfg.tls.certPath,
        keyPath: cfg.tls.keyPath,
        active: Boolean(tlsServer),
        activePort: actualTlsPort,
      },
      lanAddresses: getLanAddresses({ port: actualListeningPort, protocol: "http" }),
      sessions: remoteAuth.listSessions(currentSessionId),
    };
  };

  const buildPluginChannelStatusAliases = (bridgeStatus = {}) => {
    const aliases = {};
    const defs = pluginHost.getChannels?.() || [];
    for (const chDef of defs) {
      const cfgKey = String(chDef?.configKey || "").trim();
      if (!cfgKey || cfgKey in bridgeStatus) continue;
      const st = bridgeStatus?.channels?.[chDef.id] ?? bridge.getChannelStatus?.(chDef.id) ?? null;
      if (st && typeof st === "object") {
        aliases[cfgKey] = st;
      }
    }
    return aliases;
  };

  const execCommandAsync =
    typeof options.runCommandAsync === "function" ? options.runCommandAsync : runCommandAsync;

  const buildPluginChannelMetadata = (cfg = rawConfig) => {
    if (
      typeof pluginHost.getChannelCapabilities === "function" &&
      typeof pluginHost.getChannelEndpoints === "function"
    ) {
      return {
        channelCapabilities: pluginHost.getChannelCapabilities(cfg),
        channelEndpoints: pluginHost.getChannelEndpoints(cfg),
      };
    }
    const channelCapabilities = {};
    const channelEndpoints = {};
    const defs = pluginHost.getChannels?.() || [];
    for (const chDef of defs) {
      let enabled = true;
      if (typeof chDef?.isEnabled === "function") {
        try {
          enabled = Boolean(chDef.isEnabled(cfg));
        } catch {
          enabled = false;
        }
      }
      if (!enabled) continue;
      for (const [k, v] of Object.entries(chDef?.capabilities || {})) {
        if (typeof v === "boolean") {
          if (v) channelCapabilities[k] = true;
          else if (!(k in channelCapabilities)) channelCapabilities[k] = false;
        } else if (v !== undefined && v !== null && !(k in channelCapabilities)) {
          channelCapabilities[k] = v;
        }
      }
      for (const [k, v] of Object.entries(chDef?.endpoints || {})) {
        if (typeof v === "string" && v.trim() && !(k in channelEndpoints)) {
          channelEndpoints[k] = v.trim();
        }
      }
    }
    return { channelCapabilities, channelEndpoints };
  };

  const getCombinedStatus = (customBridgeStatus = null) => {
    let inboxSummary = { total: 0, badgeCount: 0, counts: {} };
    try {
      const snap = inboxAggregator.buildSnapshot();
      inboxSummary = { total: snap.total, badgeCount: snap.badgeCount, counts: snap.counts };
    } catch {
      // Non-fatal
    }
    const bridgeStatus = customBridgeStatus || bridge.getStatus();
    const { channelCapabilities, channelEndpoints } = buildPluginChannelMetadata(rawConfig);
    const collabSummary = collabChats.getSummary();
    const automationRunningCount =
      typeof automationRunner.getRunningTaskIds === "function" ? automationRunner.getRunningTaskIds().length : 0;
    const activeAgentRuns =
      Number(bridgeStatus?.agent?.activeTurns || 0) +
      Number(collabSummary?.busyMembers || 0) +
      automationRunningCount;
    const pendingBrowserCommands =
      typeof browserBridge.getPendingCommandCount === "function"
        ? Number(browserBridge.getPendingCommandCount() || 0)
        : Number(browserBridge._pending?.size || 0);
    return {
      ...bridgeStatus,
      ...buildPluginChannelStatusAliases(bridgeStatus),
      primaryChannelId: bridge.getPrimaryChannel?.()?.id || "",
      channelCapabilities,
      channelEndpoints,
      plugins: pluginHost.getPluginList?.() || [],
      collab: collabSummary,
      workspaceCount: workspaceStore.count(),
      inbox: inboxSummary,
      automations: {
        activeCount: typeof automationStore.getActiveCount === "function" ? automationStore.getActiveCount() : 0,
        runningCount: automationRunningCount,
      },
      workbenchActivity: {
        activeAgentRuns,
        pendingBrowserCommands,
        nativeBrowserClients: nativeBrowserClients.size,
        nativeBrowserStreamConnected: Boolean(browserStreamWsServer?.isNativeConnected?.()),
        activeRemoteBrowserSession: browserStreamWsServer?.getActiveSessionSummary?.() || null,
        nativeDisplayState: browserStreamWsServer?.getNativeDisplayState?.() || null,
      },
      lockedUse: lockedUseManager.getStatusSummary(),
      memory: {
        enabled: normalizeMemoryConfig(rawConfig.memory || {}).enabled,
        stats: memoryStore.getStats(),
        distiller: memoryDistiller.getStatus(),
        latestBackup: getLatestActiveBackup(memoryStore),
      },
      runtime: getRuntimeInfo(),
    };
  };

  let pluginsInitialized = false;
  let pluginsInitPromise = null;

  const attachCodeReviewGateway = (gw) => {
    if (!gw) return;
    codeReviewGateway = gw;
    gw.attachBridge?.(bridge);
    gw.setDesktopNotifier?.(notifyDesktop);
    bridge.setCodeReviewGateway?.(gw);
    collabChats.attach?.({ codeReviewGateway: gw });
  };

  const ensurePluginsInitialized = async () => {
    if (pluginsInitialized) return;
    if (!pluginsInitPromise) {
      pluginsInitPromise = (async () => {
        if (!options.pluginHost || !pluginHost.loaded) {
          await pluginHost.loadAll();
        }
        applyPluginModelPresets(pluginHost);
        cachedModels = null;
        cachedModelsAt = 0;

        rawConfig = normalizeConfigWithPlugins(rawConfig, profile, pluginHost);
        if (pluginHost && typeof pluginHost === "object") {
          pluginHost.config = rawConfig;
        }
        const normalizedBridgeCfg = normalizeBridgeConfig(rawConfig, rootDir, profile, pluginHost);
        bridge.config = normalizedBridgeCfg;
        if (typeof bridge._syncPluginChannels === "function") {
          bridge._syncPluginChannels(normalizedBridgeCfg);
        }
        bindChannelAdapterListeners();

        if (!codeReviewGateway) {
          const primaryReview = pluginHost.getPrimaryCodeReview?.();
          if (typeof primaryReview?.createGateway === "function") {
            try {
              const gw = primaryReview.createGateway({
                config: rawConfig,
                mrReview: rawConfig.mrReview || {},
                account: rawConfig.account || {},
                bridge,
                logger,
                notifyDesktop,
              });
              if (gw) attachCodeReviewGateway(gw);
            } catch (err) {
              logger.warn(
                `[admin] failed to initialize code review gateway from plugin "${primaryReview.id}": ${err?.message || err}`,
              );
            }
          }
        }

        pluginsInitialized = true;
      })().catch((err) => {
        pluginsInitPromise = null;
        throw err;
      });
    }
    return pluginsInitPromise;
  };

  const saveAndReloadConfig = async (nextCfg) => {
    if (!nextCfg || typeof nextCfg !== "object" || Array.isArray(nextCfg)) {
      throw new Error("Config must be a JSON object");
    }
    if (!pluginsInitialized) {
      await ensurePluginsInitialized();
    }
    let normalizedNext = { ...nextCfg };
    if (
      normalizedNext.collab !== undefined ||
      rawConfig?.collab !== undefined ||
      normalizedNext.orchestrator !== undefined
    ) {
      normalizedNext.collab = normalizeCollabCfg(
        normalizedNext.collab ?? normalizedNext.orchestrator ?? rawConfig?.collab ?? {},
      );
    }
    normalizedNext = normalizeConfigWithPlugins(normalizedNext, profile, pluginHost);
    if (normalizedNext.providers !== undefined) {
      normalizedNext.providers = normalizeProvidersConfig(normalizedNext.providers);
    }
    if (normalizedNext.voice !== undefined || rawConfig?.voice !== undefined) {
      normalizedNext.voice = normalizeVoiceConfig(
        normalizedNext.voice !== undefined ? normalizedNext.voice : rawConfig?.voice,
      );
    }
    if (normalizedNext.lockedUse !== undefined || rawConfig?.lockedUse !== undefined) {
      normalizedNext.lockedUse = normalizeLockedUseConfig(
        normalizedNext.lockedUse !== undefined ? normalizedNext.lockedUse : rawConfig?.lockedUse,
      );
    }
    const prevProvidersJson = JSON.stringify(rawConfig?.providers || null);
    const nextProvidersJson = JSON.stringify(normalizedNext?.providers || null);
    rawConfig = normalizedNext;
    if (prevProvidersJson !== nextProvidersJson) {
      cachedModels = null;
      cachedModelsAt = 0;
    }
    if (pluginHost && typeof pluginHost === "object") {
      pluginHost.config = rawConfig;
    }
    persistRawConfigAtomic(rawConfig);
    remoteAuth.applyConfig(rawConfig.remoteAccess || {});
    lockedUseManager.applyConfig(rawConfig.lockedUse || {});
    if (serverStarted && typeof syncTunnelListenerRef === "function") {
      await syncTunnelListenerRef();
    }

    const status = await bridge.reloadConfig(normalizeBridgeConfig(rawConfig, rootDir, profile, pluginHost));
    attachSessionPoolToBridge();
    bindChannelAdapterListeners();
    worktreeManager.applyConfig(rawConfig.mrReview || {});
    codeReviewGateway?.applyConfig?.(rawConfig.mrReview || {});
    if (rawConfig.mrReview?.enabled && bridge.getStatus().running) {
      codeReviewGateway?.startPolling?.();
    }
    const nextPreviewConfig = extractPreviewConfig(rawConfig);
    const nextMemoryConfig = normalizeMemoryConfig(rawConfig.memory || {});
    const nextVoiceConfig = normalizeVoiceConfig(rawConfig.voice || {});
    memoryStore.setRepoMap(rawConfig.mrReview?.repoMap || {});
    memoryDistiller.applyConfig(nextMemoryConfig, rawConfig.agent || {}, rawConfig.mrReview?.repoMap || {});
    voiceRefiner?.applyConfig?.(nextVoiceConfig, {
      agentConfig: rawConfig.agent || {},
      providersConfig: rawConfig.providers || null,
      routingConfig: rawConfig.conversationRouting || {},
      triageConfig: rawConfig.pinnedGroupTriage || {},
      memoryConfig: rawConfig.memory || {},
    });
    collabChats.applyConfig(
      rawConfig.collab || rawConfig.orchestrator || {},
      rawConfig.agent || {},
      rawConfig.mrReview || {},
      nextPreviewConfig,
      nextMemoryConfig,
      rawConfig.providers || null,
    );
    if (typeof resourceManager.applyConfig === "function") {
      resourceManager.applyConfig({
        domainSuffix: nextPreviewConfig.domainSuffix,
        portlessEnabled:
          options.portlessEnabled !== undefined ? Boolean(options.portlessEnabled) : nextPreviewConfig.usePortless,
        repoCommands: nextPreviewConfig.repoCommands,
      });
    } else if (typeof resourceManager.applyPreviewConfig === "function") {
      resourceManager.applyPreviewConfig({
        domainSuffix: nextPreviewConfig.domainSuffix,
        portlessEnabled:
          options.portlessEnabled !== undefined ? Boolean(options.portlessEnabled) : nextPreviewConfig.usePortless,
        repoCommands: nextPreviewConfig.repoCommands,
      });
    } else {
      resourceManager.domainSuffix = nextPreviewConfig.domainSuffix;
      resourceManager.repoCommands = nextPreviewConfig.repoCommands;
      if (options.portlessEnabled === undefined) {
        resourceManager.portlessEnabled = nextPreviewConfig.usePortless;
      }
    }
    const combined = getCombinedStatus(status);
    chatsRev++;
    workspacesRev++;
    auditRev++;
    emitStatusNow(combined);
    return combined;
  };

  collabChats.attach({
    bridge,
    pluginHost,
    automationStore,
    codeReviewGateway,
    worktreeManager,
    resourceManager,
    browserBridge,
    browserWatcher,
    browserQrExtractor,
    lockedUseManager,
    ensureRemoteBrowserLockedUseLease,
    memoryStore,
    memoryDistiller,
    workspaceStore,
    permissionGuard,
    checkpointManager,
    getAdminBaseUrl,
    getRawConfig: () => rawConfig,
    saveAndReloadConfig,
    enrichSessionTitle,
  });

  const fetchLiveAgyModels = async ({ forceRefresh = false, binOverride = undefined } = {}) => {
    const now = Date.now();
    const cleanOverride = binOverride !== undefined ? String(binOverride || "").trim() : "";
    const useCustomBin = Boolean(cleanOverride);
    if (!forceRefresh && !useCustomBin && cachedModels && now - cachedModelsAt < 5 * 60 * 1000) {
      return cachedModels;
    }
    let agyModels;
    try {
      if (typeof options.fetchAgyModels === "function") {
        const rawList = await options.fetchAgyModels({
          forceRefresh: Boolean(forceRefresh),
          ...(useCustomBin ? { binPath: expandHomePath(cleanOverride) } : {}),
        });
        agyModels =
          Array.isArray(rawList) && rawList.length > 0
            ? rawList.map((m) => inferModelCatalogEntry(m, { cliProvider: "agy" }))
            : buildDefaultModelCatalog();
      } else {
        const rawAgyBin =
          cleanOverride ||
          String(rawConfig?.providers?.items?.agy?.binPath || "").trim() ||
          rawConfig.agent?.agyBin ||
          "agy";
        const agyBin = expandHomePath(rawAgyBin) || "agy";
        const r = await runCommandAsync(agyBin, ["models"], { timeoutMs: 8000 });
        agyModels = r.code === 0 ? parseAgyModelsOutput(r.stdout) : buildDefaultModelCatalog();
      }
    } catch {
      agyModels = buildDefaultModelCatalog();
    }
    if (!useCustomBin) {
      cachedModels = agyModels;
      cachedModelsAt = now;
    }
    return agyModels;
  };

  const detectProviderViews = async ({
    forceRefresh = false,
    providerId = "",
    binPathOverride = undefined,
    codexHomeOverride = undefined,
    agyModels: preloadedAgyModels = null,
  } = {}) => {
    const providersCfg = normalizeProvidersConfig(rawConfig?.providers);
    const cleanTargetId = String(providerId || "").trim().toLowerCase();
    const binOverrides = {};
    for (const [pid, item] of Object.entries(providersCfg.items || {})) {
      const bp = String(item?.binPath || "").trim();
      if (bp) binOverrides[pid] = bp;
    }
    let effectiveCodexHomeOverride = String(providersCfg.items?.codex?.codexHome || "").trim();

    if (cleanTargetId && binPathOverride !== undefined) {
      const cleanBin = String(binPathOverride || "").trim();
      if (cleanBin) binOverrides[cleanTargetId] = cleanBin;
      else delete binOverrides[cleanTargetId];
    }
    if ((!cleanTargetId || cleanTargetId === "codex") && codexHomeOverride !== undefined) {
      effectiveCodexHomeOverride = String(codexHomeOverride || "").trim();
    }

    const detectOpts = { forceRefresh: Boolean(forceRefresh) };
    if (Object.keys(binOverrides).length > 0) {
      detectOpts.binOverrides = binOverrides;
    }
    if (effectiveCodexHomeOverride) {
      detectOpts.codexHome = effectiveCodexHomeOverride;
    }

    let rawDetected = [];
    try {
      const probed = await detectProvidersFn(detectOpts);
      rawDetected = Array.isArray(probed) ? probed : [];
    } catch (err) {
      logger.warn?.(`[admin] detectProviders failed: ${err?.message || err}`);
      rawDetected = [];
    }

    const detectedAgyEntry = rawDetected.find(
      (p) => String(p?.id || "").trim().toLowerCase() === "agy",
    );
    let liveAgyModels = Array.isArray(preloadedAgyModels) && preloadedAgyModels.length > 0
      ? preloadedAgyModels
      : null;
    if (!liveAgyModels && detectedAgyEntry && detectedAgyEntry.available !== false) {
      liveAgyModels = await fetchLiveAgyModels({
        forceRefresh: Boolean(forceRefresh),
        binOverride: cleanTargetId === "agy" ? binPathOverride : undefined,
      });
    }

    const providers = rawDetected.map((p) => {
      const pid = String(p?.id || "").trim().toLowerCase();
      const itemCfg = providersCfg.items?.[pid] || {};
      const enabled = pid === "agy" ? true : itemCfg.enabled === true;
      const connected = enabled;
      const isDefault = pid === providersCfg.defaultProvider;
      const configuredBinPath =
        cleanTargetId === pid && binPathOverride !== undefined
          ? String(binPathOverride || "").trim()
          : String(itemCfg.binPath || "").trim();
      const configuredCodexHome =
        pid === "codex"
          ? codexHomeOverride !== undefined
            ? String(codexHomeOverride || "").trim()
            : String(itemCfg.codexHome || "").trim()
          : "";

      const detectedDefaultModel = String(p?.defaultModel || "").trim();
      const detectedDefaultEffort = normalizeEffort(p?.defaultEffort || "");
      const rawProviderModels =
        pid === "agy" && Array.isArray(liveAgyModels) && liveAgyModels.length > 0
          ? liveAgyModels
          : Array.isArray(p?.models)
            ? p.models
            : [];
      const models = rawProviderModels
        .map((m) =>
          normalizeModelEntry(m, {
            cliProvider: pid || "agy",
            defaultModel: detectedDefaultModel,
            defaultEffort: detectedDefaultEffort,
            fallbackContextWindowMax: p?.configContextWindow || 0,
          }),
        )
        .filter(Boolean);

      const savedDefaultModel = String(itemCfg.defaultModel || "").trim();
      const savedDefaultEffort = normalizeEffort(itemCfg.defaultEffort || "");
      const codexHomeChanged =
        pid === "codex" &&
        codexHomeOverride !== undefined &&
        String(codexHomeOverride || "").trim() !== String(itemCfg.codexHome || "").trim();
      const savedModelInCatalog =
        Boolean(savedDefaultModel) &&
        (models.length === 0 ||
          models.some((m) => m.id === savedDefaultModel || m.baseId === savedDefaultModel));
      const useSavedModel = Boolean(savedDefaultModel) && (!codexHomeChanged || savedModelInCatalog);
      const useSavedEffort =
        Boolean(savedDefaultEffort) && (!codexHomeChanged || !savedDefaultModel || savedModelInCatalog);

      let effectiveDefaultModel = useSavedModel ? savedDefaultModel : detectedDefaultModel;
      if (
        !useSavedModel &&
        models.length > 0 &&
        (!effectiveDefaultModel || !models.some((m) => m.id === effectiveDefaultModel))
      ) {
        effectiveDefaultModel = models[0]?.id || effectiveDefaultModel;
      }
      if (!effectiveDefaultModel) {
        effectiveDefaultModel = models[0]?.id || "";
      }

      if (effectiveDefaultModel && models.some((m) => m.id === effectiveDefaultModel)) {
        for (const m of models) m.isDefault = m.id === effectiveDefaultModel;
      }
      const matchedDefaultEntry = models.find((m) => m.id === effectiveDefaultModel) || models[0] || null;
      const effectiveDefaultEffort =
        (useSavedEffort ? savedDefaultEffort : "") ||
        detectedDefaultEffort ||
        matchedDefaultEntry?.defaultEffort ||
        "";

      return {
        id: pid || String(p?.id || ""),
        name: String(p?.name || pid || ""),
        available: Boolean(p?.available),
        enabled,
        connected,
        isDefault,
        binary: String(p?.binary || pid || ""),
        binaryPath: String(p?.binaryPath || ""),
        binPath: configuredBinPath,
        codexHome: configuredCodexHome,
        version: String(p?.version || ""),
        defaultModel: effectiveDefaultModel,
        defaultEffort: effectiveDefaultEffort,
        modelCount: models.length,
        configSource: String(p?.configSource || "preset"),
        configPath: String(p?.configPath || ""),
        catalogPath: String(p?.catalogPath || ""),
        ...(p?.configContextWindow > 0 ? { configContextWindow: p.configContextWindow } : {}),
        models,
        capabilities: p?.capabilities && typeof p.capabilities === "object" ? { ...p.capabilities } : {},
        connectedAt: Number(itemCfg.connectedAt || 0),
        error: String(p?.error || ""),
      };
    });

    return {
      defaultProvider: providersCfg.defaultProvider,
      providers,
    };
  };

  const buildAggregatedModelsResponse = async ({ forceRefresh = false, providerFilter = "all" } = {}) => {
    const cleanFilter = String(providerFilter || "all").trim().toLowerCase() || "all";
    const needAgyModels = cleanFilter === "all" || cleanFilter === "agy";
    const agyModels = needAgyModels ? await fetchLiveAgyModels({ forceRefresh }) : [];

    const { defaultProvider, providers } = await detectProviderViews({
      forceRefresh,
      agyModels: agyModels.length > 0 ? agyModels : null,
    });

    const aggregated = [];
    const seenKeys = new Set();
    const appendModel = (entry) => {
      if (!entry || !entry.id) return;
      const cli = String(entry.cliProvider || "agy").trim().toLowerCase() || "agy";
      const key = `${cli}:${entry.id}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      aggregated.push({
        ...entry,
        cliProvider: cli,
        supportedEfforts: Array.isArray(entry.supportedEfforts) ? [...entry.supportedEfforts] : [],
      });
    };

    if (needAgyModels) {
      for (const m of agyModels) {
        appendModel(inferModelCatalogEntry(m, { cliProvider: "agy" }));
      }
    }

    for (const p of providers) {
      if (!p || !p.id || p.id === "agy") continue;
      if (cleanFilter === "all") {
        if (!p.available || !p.connected) continue;
      } else if (p.id === cleanFilter) {
        if (!p.available) continue;
      } else {
        continue;
      }
      for (const m of p.models) {
        appendModel(m);
      }
    }

    return {
      defaultProvider,
      models: aggregated,
      providers,
    };
  };

  const resolveRepoCwdFromConfig = (repoName = "", fallbackText = "") => {
    const repoMap = rawConfig.mrReview?.repoMap;
    if (!repoMap || typeof repoMap !== "object") return "";
    const entries = Object.entries(repoMap).filter(([k, v]) => k && v);
    const cleanRepo = String(repoName || "").trim().toLowerCase();
    if (cleanRepo) {
      const exact = entries.find(([k]) => k.toLowerCase() === cleanRepo);
      if (exact) return String(exact[1]);
    }
    const hay = String(fallbackText || "").toLowerCase();
    if (hay) {
      const sorted = [...entries].sort((a, b) => b[0].length - a[0].length);
      for (const [k, v] of sorted) {
        const escaped = k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, "i").test(hay)) {
          return String(v);
        }
      }
    }
    return "";
  };

  const notifyBotCollabMacOs = (title, body, { chatId = "", itemId = "" } = {}) => {
    if (options.notifyMacOs === false) return { delivered: false, channel: "disabled" };
    if (rawConfig.botMessageTriage?.notifyMacOs === false) return { delivered: false, channel: "disabled" };
    return notifyDesktop({ title, body, chatId, itemId });
  };

  bridge.setActiveCollabChatsProvider(() => collabChats.getActiveChatsForRouting({ limit: 15 }));

  bridge.setAutoReplyEscalator(
    ({ escalation, msg, auditEntry, recentMessages, channel, channelMeta }) => {
      const mergedMeta = {
        ...(auditEntry?.channelMeta && typeof auditEntry.channelMeta === "object" ? auditEntry.channelMeta : {}),
        ...(msg?.channelMeta && typeof msg.channelMeta === "object" ? msg.channelMeta : {}),
        ...(channelMeta && typeof channelMeta === "object" ? channelMeta : {}),
        ...(msg?.senderUserName || auditEntry?.senderUserName
          ? { senderUserName: String(msg?.senderUserName || auditEntry?.senderUserName).trim() }
          : {}),
      };
      return collabChats.createChatFromAutoReply({
        sessionId: msg.sessionId,
        sessionTitle: enrichSessionTitle(msg.sessionId) || msg.sessionTitle || msg.senderName || msg.sessionId,
        chatType: msg.chatType || "dm",
        auditEntry,
        recentMessages,
        title: escalation.title,
        prompt: escalation.prompt,
        defaultCwd: escalation.defaultCwd || resolveRepoCwdFromConfig(escalation.repoName, msg.cleanText || msg.text),
        targetChatId: escalation.targetChatId || "",
        autoReplyOnComplete: escalation.autoReplyOnComplete,
        initialRoles: escalation.initialRoles,
        channel: channel || msg.channel || auditEntry?.channel || "",
        channelMeta: Object.keys(mergedMeta).length > 0 ? mergedMeta : null,
      });
    },
  );

  bridge.setBotCollabLauncher(({ triage, msg, auditEntry, recentMessages, sessionTitle }) => {
    const resolvedCwd = resolveRepoCwdFromConfig(triage?.repoName, `${triage?.taskSummary || ""}\n${msg.cleanText || msg.text || ""}`);
    const mergedMeta = {
      ...(auditEntry?.channelMeta && typeof auditEntry.channelMeta === "object" ? auditEntry.channelMeta : {}),
      ...(msg?.channelMeta && typeof msg.channelMeta === "object" ? msg.channelMeta : {}),
      ...(msg?.senderUserName || auditEntry?.senderUserName
        ? { senderUserName: String(msg?.senderUserName || auditEntry?.senderUserName).trim() }
        : {}),
    };
    const res = collabChats.openOrReuseChatFromExternalMessage({
      sessionId: msg.sessionId,
      sessionTitle: enrichSessionTitle(msg.sessionId) || sessionTitle || msg.sessionTitle || msg.senderName || msg.sessionId,
      chatType: msg.chatType || "dm",
      auditEntry,
      recentMessages,
      title: triage?.title || "",
      prompt: triage?.taskSummary || "",
      defaultCwd: resolvedCwd,
      targetChatId: triage?.collabAction === "reuse" ? triage.targetChatId || "" : "",
      autoReplyOnComplete: Boolean(rawConfig.botMessageTriage?.autoReplyOnComplete ?? false),
      source: "bot_triage",
      triage,
      channel: msg.channel || auditEntry?.channel || "",
      channelMeta: Object.keys(mergedMeta).length > 0 ? mergedMeta : null,
    });
    const notifChatId = String(res.chat?.id || "").trim();
    const msgKey = String(msg?.messageId || msg?.id || auditEntry?.id || "").trim();
    const notifItemId = msgKey
      ? `bot-collab-${notifChatId || "chat"}-${msgKey}`
      : `bot-collab-${notifChatId || "chat"}-${res.reused ? "reuse" : "open"}-${Date.now()}`;
    notifyBotCollabMacOs(
      res.reused ? "已复用协作群聊" : "已拉起协作群聊",
      `${res.chat?.title || "协作对话"}（来自 ${msg.senderName || "机器人"}）`,
      { chatId: notifChatId, itemId: notifItemId },
    );
    return res;
  });

  let lastBroadcastStatusJson = "";
  let statusBroadcastTimer = null;
  let lastStatusEmitAt = 0;
  const statusMinIntervalMs = Math.max(
    100,
    Number.isFinite(Number(options.statusMinIntervalMs ?? rawConfig.sse?.statusMinIntervalMs))
      ? Number(options.statusMinIntervalMs ?? rawConfig.sse?.statusMinIntervalMs)
      : STATUS_BROADCAST_MIN_INTERVAL_MS,
  );

  const emitStatusNow = (customStatus = null) => {
    if (statusBroadcastTimer) {
      clearTimeout(statusBroadcastTimer);
      statusBroadcastTimer = null;
    }
    if (sseClients.size === 0) return;
    const statusObj = customStatus || getCombinedStatus();
    const json = JSON.stringify(statusObj);
    if (json === lastBroadcastStatusJson) return;
    lastBroadcastStatusJson = json;
    lastStatusEmitAt = Date.now();
    broadcastSseRaw(`event: status\ndata: ${json}\n\n`, { droppable: true });
  };

  const scheduleStatusBroadcast = () => {
    if (sseClients.size === 0) return;
    if (statusBroadcastTimer) return;
    const elapsed = Date.now() - lastStatusEmitAt;
    const delayMs =
      elapsed >= statusMinIntervalMs ? 120 : Math.max(120, statusMinIntervalMs - elapsed);
    statusBroadcastTimer = setTimeout(() => {
      statusBroadcastTimer = null;
      emitStatusNow();
    }, delayMs);
    statusBroadcastTimer.unref?.();
  };
  scheduleStatusBroadcastRef = scheduleStatusBroadcast;

  // Single shared heartbeat timer for all SSE clients (replaces N per-client intervals)
  const ssePingTimer = setInterval(() => {
    if (sseClients.size > 0) {
      broadcastSseRaw(": ping\n\n", { droppable: true });
      if (sseDeltaBus.getStats().lightClientCount > 0) {
        sseDeltaBus.emitQuietClock({ revision: chatsRev });
      }
    }
    if (nativeBrowserClients.size > 0) {
      broadcastNativeSseRaw(": ping\n\n", { droppable: true });
    }
  }, 15000);
  ssePingTimer.unref?.();

  bridge.onAuditEvent(({ type, entry }) => {
    auditRev++;
    if (sseClients.size === 0) return;
    const formatted = formatAuditForUi(entry);
    const cooldown = formatted?.sessionId ? getSessionCooldownInfo(formatted.sessionId) : null;
    broadcastSse("audit", {
      type,
      entry: formatted,
      ...(cooldown ? cooldown : {}),
    });
  });

  collabChats.onEvent((ev) => {
    if (!ev || typeof ev !== "object") return;
    if (ev.type === "turn_stream") {
      sseDeltaBus.emitTurnStream(ev);
      return;
    }
    if (ev.type === "member_progress") {
      chatsRev++;
      sseDeltaBus.emitMemberProgress(ev);
      if (ev.busy !== undefined) {
        scheduleStatusBroadcast();
      }
      return;
    }
    chatsRev++;
    if (ev.type === "message_appended") {
      const flushMemberId =
        ev.memberId || ev.message?.sender?.memberId || ev.message?.memberId || ev.message?.fromMemberId || "";
      if (ev.chatId && flushMemberId) {
        sseDeltaBus.flushTurnStream(ev.chatId, flushMemberId);
      }
      recordSyncChange("message_appended", { chatId: ev.chatId || "", messageId: ev.message?.id || "" });
      sseDeltaBus.emitMessageAppended(ev);
      scheduleInboxBroadcast();
      scheduleStatusBroadcast();
      return;
    }
    if (ev.type === "message_updated") {
      sseDeltaBus.emitMessageUpdated(ev);
      return;
    }
    if (ev.type === "chat_meta_delta") {
      recordSyncChange("chat_meta_delta", { chatId: ev.chatId || "" });
      sseDeltaBus.emitChatMetaDelta(ev);
      scheduleStatusBroadcast();
      return;
    }
    if (ev.type === "chat_updated") {
      const isLegacyOnly = Boolean(
        ev.legacyOnly ||
          ev.deltaCovered ||
          ev.structural === false ||
          ev.reason === "message_appended" ||
          ev.reason === "message_updated" ||
          ev.reason === "member_progress" ||
          ev.reason === "chat_meta_delta",
      );
      broadcastChatUpdated(ev, {
        legacyOnly: isLegacyOnly,
        metaOnly: Boolean(!isLegacyOnly && ev.metaOnly),
        timelineChanged: Boolean(ev.timelineChanged),
      });
      mrRev++;
      scheduleInboxBroadcast();
    } else if (ev.type === "chat_created" || ev.type === "chat_forked") {
      if (ev.chat) {
        broadcastChatCreated(ev.chat, ev.summary || null);
      }
      scheduleInboxBroadcast();
    } else if (ev.type === "chat_rewound") {
      if (ev.chat) {
        broadcastChatUpdated(ev.chat, { timelineChanged: true });
      }
      scheduleInboxBroadcast();
    } else if (ev.type === "chat_removed") {
      terminalManager.closeChatTerminals?.(ev.chatId);
      permissionGuard.cancelChatApprovals?.(ev.chatId, "协作对话已删除");
      asyncCheckpointScheduler.cancel(ev.chatId);
      perfRoutes.invalidateChatCaches(ev.chatId);
      sseDeltaBus.clearChatState(ev.chatId);
      recordSyncChange("chat_removed", { chatId: ev.chatId || "" });
      broadcastSse("chat_removed", { chatId: ev.chatId });
      scheduleInboxBroadcast();
    } else if (ev.type === "user_question_created" && ev.question?.id) {
      const q = ev.question;
      const qChatId = String(ev.chatId || q.chatId || "").trim();
      const chatTitle = String(
        ev.chatTitle ||
          (qChatId
            ? typeof collabChats?._getRawChat === "function"
              ? collabChats._getRawChat(qChatId)?.title
              : collabChats?.getChat?.(qChatId)?.title
            : "") ||
          "",
      ).trim();
      const qTitle =
        String(q.title || q.questions?.[0]?.question || "").trim() || "待回答确认问题";
      const qSummary = summarizeAskUserQuestion(q);
      const askerLabel = String(q.asker?.label || q.memberLabel || "").trim();
      notifyDesktop({
        title: qTitle,
        subtitle: chatTitle || (askerLabel ? `来自 @${askerLabel}` : ""),
        body:
          qSummary && qSummary !== qTitle
            ? qSummary
            : askerLabel
              ? `来自 @${askerLabel} · 等待你的决策与回复`
              : "等待你的决策与回复",
        chatId: qChatId,
        itemId: `question:${qChatId}:${q.id}`,
      });
      scheduleInboxBroadcast();
    } else if (
      ev.type === "permission_requested" ||
      ev.type === "permission_decided" ||
      ev.type === "permission_cancelled" ||
      ev.type === "permission_timeout"
    ) {
      broadcastPermissionSse(ev);
    } else if (ev.type === "permission_mode_changed") {
      broadcastSse(ev.type, ev);
    } else if (ev.type === "context_compacted") {
      if (sseDeltaBus.getStats().clientCount === 0) {
        broadcastSse(ev.type, ev);
      } else {
        const legacyFrame = `event: context_compacted\ndata: ${JSON.stringify(ev)}\n\n`;
        sseDeltaBus.writeRawToAll(legacyFrame, {
          droppable: false,
          isLegacy: true,
          trackBytes: true,
          filter: (c) => !c.supportsDelta,
        });
        const { chat: compactedChat, ...deltaEv } = ev;
        const deltaFrame = `event: context_compacted\ndata: ${JSON.stringify(deltaEv)}\n\n`;
        sseDeltaBus.writeRawToAll(deltaFrame, {
          droppable: false,
          isLegacy: false,
          trackBytes: true,
          filter: (c) => c.supportsDelta,
        });
        if (compactedChat && compactedChat.id) {
          sseDeltaBus.emitChatMetaDelta({
            chatId: compactedChat.id,
            patch: {
              compacting: Boolean(compactedChat.compacting),
              compactingMode: compactedChat.compactingMode || "",
              usage: compactedChat.usage ?? null,
              members: compactedChat.members,
            },
            updatedAt: compactedChat.updatedAt,
          });
        }
      }
    } else if (
      ev.type === "checkpoint_created" ||
      ev.type === "context_usage" ||
      ev.type === "context_compacting"
    ) {
      broadcastSse(ev.type, ev);
    }
    scheduleStatusBroadcast();
  });

  let memoryEventSeq = 0;
  memoryStore.onEvent((ev) => {
    memoryEventSeq++;
    broadcastSse("memory_updated", {
      action: ev.action,
      memory: ev.memory || null,
      memoryId: ev.memoryId || ev.memory?.id || "",
      ...(Array.isArray(ev.updatedIds) ? { updatedIds: ev.updatedIds } : {}),
      ...(Array.isArray(ev.deletedIds) ? { deletedIds: ev.deletedIds } : {}),
      ...(ev.restoredCount !== undefined ? { restoredCount: ev.restoredCount } : {}),
      stats: memoryStore.getStats(),
    });
    scheduleStatusBroadcast();
  });

  memoryDistiller.onEvent((ev) => {
    broadcastSse("memory_distill_status", ev);
  });

  workspaceStore.onEvent((ev) => {
    workspacesRev++;
    chatsRev++;
    broadcastSse("workspaces_updated", {
      action: ev.action || "updated",
      workspace: ev.workspace || null,
      workspaceId: ev.workspaceId || ev.workspace?.id || "",
      workspaces: ev.workspaces || workspaceStore.list(),
    });
    scheduleStatusBroadcast();
  });

  if (typeof bridge.onSessionTitlesUpdated === "function") {
    bridge.onSessionTitlesUpdated(({ entries = [] } = {}) => {
      let validCount = 0;
      for (const item of entries) {
        const sid = String(item?.sessionId || "").trim();
        const title = String(item?.title || "").trim();
        if (!sid || !title || title === sid) continue;
        sessionTitleMap.set(sid, title);
        validCount++;
      }
      if (validCount > 0) {
        auditRev++;
        broadcastSse("autoreply_refresh", { reason: "titles_synced", count: validCount });
      }
    });
  }

  let lastCriticalBridgeStatusSig = "";
  bridge.onStatusChange((status) => {
    auditRev++;
    const nextCriticalSig = JSON.stringify({
      running: Boolean(status?.running),
      paused: Boolean(status?.paused),
      connected: Boolean(status?.connected),
      lastError: status?.lastError || "",
      activeChannels: Array.isArray(status?.activeChannels) ? status.activeChannels : [],
      dryRun: Boolean(status?.dryRun),
    });
    if (nextCriticalSig !== lastCriticalBridgeStatusSig) {
      lastCriticalBridgeStatusSig = nextCriticalSig;
      emitStatusNow(getCombinedStatus(status));
    } else {
      scheduleStatusBroadcast();
    }
    titleSyncController.handleStatusChange(status);
  });

  const chatsEndpointCache = new Map(); // cacheKey -> { sig, etag, rawBuf, gzBuf, brBuf }
  let workspacesEndpointCache = null; // { sig, etag, rawBuf, gzBuf, brBuf }
  let autoReplyEndpointCache = null; // { rev, builtAt, etag, rawBuf, gzBuf, brBuf }
  let endpointCacheSeq = 0;

  const computeLiveChatsFingerprint = () => {
    const rawList = Array.isArray(collabChats?.state?.chats) ? collabChats.state.chats : null;
    if (!rawList) return null;
    const parts = new Array(rawList.length + 2);
    parts[0] = String(chatsRev);
    parts[1] = String(workspacesRev);
    for (let i = 0; i < rawList.length; i++) {
      const c = rawList[i];
      if (!c) {
        parts[i + 2] = "";
        continue;
      }
      const pinFlag = c.pinned ? 1 : 0;
      const pinAtRaw = pinFlag ? Number(c.pinnedAt || 0) : 0;
      const pinAt = Number.isFinite(pinAtRaw) && pinAtRaw > 0 ? pinAtRaw : 0;
      const tlLen = Array.isArray(c.timeline) ? c.timeline.length : 0;
      const pqLen = Array.isArray(c.pendingQuestions) ? c.pendingQuestions.length : 0;
      parts[i + 2] =
        `${c.id || ""}\x1f${c.title || ""}\x1f${c.status || ""}\x1f${pinFlag}\x1f${pinAt}` +
        `\x1f${c.workspaceId || ""}\x1f${Number(c.unreadCount || 0)}\x1f${Number(c.updatedAt || 0)}\x1f${tlLen}\x1f${pqLen}`;
    }
    return parts.join("\x1e");
  };

  const toSummaryChat = (c) => {
    if (!c || typeof c !== "object") return c;
    const archived = c.archived !== undefined ? Boolean(c.archived) : c.status === "archived";
    const pinned = Boolean(c.pinned);
    const rawPinnedAt = Number(c.pinnedAt || 0);
    const pinnedAt = pinned && Number.isFinite(rawPinnedAt) && rawPinnedAt > 0 ? rawPinnedAt : 0;
    const cwd = c.cwd || c.defaultCwd || "";
    if (c._summary === true && Array.isArray(c.timeline) && c.timeline.length === 0 && typeof c.timelineCount === "number") {
      return c.archived !== undefined &&
        c.cwd !== undefined &&
        typeof c.pinned === "boolean" &&
        typeof c.pinnedAt === "number" &&
        c.pinned === pinned &&
        c.pinnedAt === pinnedAt
        ? c
        : { ...c, archived, pinned, pinnedAt, cwd };
    }
    const { timeline, ...rest } = c;
    const timelineCount =
      typeof c.timelineCount === "number" ? c.timelineCount : Array.isArray(timeline) ? timeline.length : 0;
    return {
      ...rest,
      archived,
      pinned,
      pinnedAt,
      cwd,
      _summary: true,
      timeline: [],
      timelineCount,
    };
  };

  const proxyScriptCache = new Map(); // `${proxyPrefix}\0${targetBaseUrl}` -> { telemetryTag, scriptTag }
  const getCachedProxyScripts = (proxyPrefix, targetBaseUrl) => {
    const key = `${proxyPrefix}\0${targetBaseUrl}`;
    let hit = proxyScriptCache.get(key);
    if (hit) return hit;
    hit = {
      telemetryTag: buildPreviewTelemetryAndCmdScript(proxyPrefix, targetBaseUrl),
      scriptTag: buildPreviewInspectorScript(proxyPrefix, targetBaseUrl),
    };
    if (proxyScriptCache.size >= PROXY_SCRIPT_CACHE_MAX) {
      const oldest = proxyScriptCache.keys().next().value;
      if (oldest !== undefined) proxyScriptCache.delete(oldest);
    }
    proxyScriptCache.set(key, hit);
    return hit;
  };

  const handleBrowserProxy = createBrowserProxyHandler({
    resourceManager,
    getCachedProxyScripts,
    getSelfPorts: () =>
      [actualListeningPort, actualTunnelPort, actualTlsPort].filter(
        (p) => Number.isInteger(p) && p > 0,
      ),
    timeoutMs: options.browserProxyTimeoutMs,
    env: options.browserProxyEnv || process.env,
    logger,
  });

  const handleApi = async (req, res, urlObj) => {
    const pathname = urlObj.pathname;
    const method = req.method || "GET";

    if (!pluginsInitialized) {
      await ensurePluginsInitialized();
    }

    if (method === "GET" && pathname === "/api/plugins") {
      return sendJson(res, 200, {
        ok: true,
        plugins: pluginHost.getPluginList(),
      });
    }

    if (method === "GET" && pathname === "/api/plugins/ui-manifest") {
      return sendJson(res, 200, {
        ok: true,
        ...pluginHost.getUiManifest(rawConfig),
      });
    }

    const pluginAssetMatch = pathname.match(/^\/api\/plugins\/([^/]+)\/assets\/(.+)$/);
    if ((method === "GET" || method === "HEAD") && pluginAssetMatch) {
      let pluginId = "";
      let relAssetPath = "";
      try {
        pluginId = decodeURIComponent(pluginAssetMatch[1]).trim();
        relAssetPath = pluginAssetMatch[2]
          .split("/")
          .map((seg) => decodeURIComponent(seg))
          .join("/");
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid plugin asset path encoding" });
      }
      const resolvedAssetPath = pluginHost.resolveUiAsset(pluginId, relAssetPath);
      if (!resolvedAssetPath) {
        return sendJson(res, 404, { ok: false, error: "Plugin asset not found" });
      }
      const ext = path.extname(resolvedAssetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || guessMimeFromExt(resolvedAssetPath);
      const asset = await loadStaticAssetCached(resolvedAssetPath, contentType);
      if (!asset) {
        return sendJson(res, 404, { ok: false, error: "Plugin asset not found" });
      }
      await sendCachedStaticAsset(req, res, asset, { cacheControl: "no-cache" });
      return;
    }

    if (method === "GET" && pathname === "/api/status") {
      return sendJson(res, 200, {
        ok: true,
        status: getCombinedStatus(),
        workspaces: workspaceStore.list(),
      });
    }

    const pushFocusLiveSnapshotsToClient = (targetClientId, chatIds) => {
      if (
        !targetClientId ||
        !Array.isArray(chatIds) ||
        chatIds.length === 0 ||
        typeof collabChats.getLiveMembersForFocusSync !== "function"
      ) {
        return;
      }
      for (const cid of chatIds) {
        const liveMembers = collabChats.getLiveMembersForFocusSync(cid);
        if (!Array.isArray(liveMembers) || liveMembers.length === 0) continue;
        const nowTs = Date.now();
        for (const member of liveMembers) {
          if (!member || !member.id) continue;
          const rt = member.runtime || {};
          const liveWorkLog = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
          const lastActivity = String(rt.lastActivity || "");
          const startedAt = Number(rt.startedAt || 0);
          sseDeltaBus.sendToClient(
            targetClientId,
            "member_progress",
            {
              chatId: cid,
              memberId: member.id,
              busy: Boolean(rt.busy),
              inTurn: Boolean(rt.inTurn),
              startedAt,
              status: member.status || "",
              currentTask: member.currentTask || "",
              activity: lastActivity,
              lastActivity,
              progress: rt.progress || null,
              diffStats: rt.diffStats || null,
              pendingCount: Number(rt.pendingCount || 0),
              pendingJobs: Array.isArray(rt.pendingJobs) ? rt.pendingJobs : [],
              usage: rt.usage || null,
              workLogPatch: { op: "replace", items: liveWorkLog },
              updatedAt: nowTs,
            },
            { droppable: false },
          );
          const role = String(member.role || "").trim();
          const liveStreamSeq = Number(rt.liveStreamSeq || 0);
          const liveStreamingText = String(rt.liveStreamingText || "");
          const liveThinkingText = String(rt.liveThinkingText || "");
          if ((!role || role === "moderator") && (liveStreamSeq > 0 || liveStreamingText || liveThinkingText)) {
            sseDeltaBus.sendToClient(
              targetClientId,
              "turn_stream",
              {
                chatId: cid,
                memberId: member.id,
                firstSeq: 1,
                seq: liveStreamSeq,
                textDelta: "",
                thinkingDelta: "",
                accumulatedText: liveStreamingText,
                accumulatedThinking: liveThinkingText,
                startedAt,
                activity: lastActivity,
                reset: true,
                snapshot: true,
                updatedAt: nowTs,
              },
              { droppable: false },
            );
          }
        }
      }
    };

    if (method === "GET" && pathname === "/api/events") {
      const deltaParam = String(urlObj.searchParams.get("delta") || "").trim().toLowerCase();
      const supportsDelta = deltaParam === "1" || deltaParam === "true";
      const rawScope = String(urlObj.searchParams.get("scope") || "full").trim().toLowerCase();
      const sseScope = rawScope === "light" || rawScope === "list" ? rawScope : "full";
      const rawClientId = String(urlObj.searchParams.get("clientId") || "").trim();
      const clientId = rawClientId || `sse_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      const rawChats = String(urlObj.searchParams.get("chats") || "").trim();
      const activeChatIds = rawChats
        ? rawChats
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res._remoteSessionId = req._remoteAuth?.session?.id || null;
      res._sseClientId = clientId;
      res._supportsDelta = supportsDelta;

      try {
        if (supportsDelta) {
          res.write(`event: sse_hello\ndata: ${JSON.stringify({ clientId, supportsDelta: true })}\n\n`);
        }
        const initialJson = JSON.stringify(getCombinedStatus());
        lastBroadcastStatusJson = initialJson;
        res.write(`event: status\ndata: ${initialJson}\n\n`);
      } catch {
        try {
          res.destroy();
        } catch {}
        return;
      }

      sseClients.add(res);
      const hasExplicitActiveChats =
        supportsDelta && activeChatIds.length > 0 && !activeChatIds.includes("*");
      const uniqueInitChats = hasExplicitActiveChats ? Array.from(new Set(activeChatIds)) : [];
      for (const cid of uniqueInitChats) {
        sseDeltaBus.flushTurnStream(cid);
      }
      sseDeltaBus.registerClient(clientId, res, { activeChatIds, supportsDelta, scope: sseScope });
      if (hasExplicitActiveChats) {
        pushFocusLiveSnapshotsToClient(clientId, uniqueInitChats);
      }

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        sseClients.delete(res);
        sseBackpressureFallback.reset(res);
        if (sseDeltaBus._clients?.get(clientId)?.res === res) {
          sseDeltaBus.unregisterClient(clientId);
        }
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }

    if (method === "POST" && pathname === "/api/events/focus") {
      const body = await readJsonBody(req);
      const clientId = String(body?.clientId || "").trim();
      if (!clientId) {
        return sendJson(res, 400, { ok: false, error: "clientId is required" });
      }
      const rawIds = body?.activeChatIds !== undefined ? body.activeChatIds : body?.chatIds;
      let normalizedChatIds = [];
      let focusArg = [];
      if (rawIds === null) {
        focusArg = null;
        normalizedChatIds = [];
      } else if (rawIds === undefined) {
        focusArg = [];
        normalizedChatIds = [];
      } else if (Array.isArray(rawIds)) {
        normalizedChatIds = rawIds.map((s) => String(s || "").trim()).filter(Boolean);
        focusArg = normalizedChatIds;
      } else {
        return sendJson(res, 400, { ok: false, error: "activeChatIds must be an array of strings" });
      }
      const focusClient = sseDeltaBus._clients?.get(clientId) || null;
      const newlyFocusedChatIds = [];
      if (focusClient?.supportsDelta && Array.isArray(focusArg) && !focusArg.includes("*")) {
        const seenFocus = new Set();
        for (const cid of focusArg) {
          if (!cid || seenFocus.has(cid)) continue;
          seenFocus.add(cid);
          if (!focusClient.focusDeclared || !sseDeltaBus.isClientInterestedInChat(clientId, cid)) {
            newlyFocusedChatIds.push(cid);
          }
        }
      }
      for (const cid of newlyFocusedChatIds) {
        sseDeltaBus.flushTurnStream(cid);
      }
      const updated = sseDeltaBus.setClientFocus(clientId, focusArg);
      if (updated && newlyFocusedChatIds.length > 0) {
        pushFocusLiveSnapshotsToClient(clientId, newlyFocusedChatIds);
      }
      return sendJson(res, 200, {
        ok: true,
        clientId,
        activeChatIds: normalizedChatIds,
        updated,
      });
    }

    if (method === "POST" && pathname === "/api/pool/prewarm") {
      const body = await readJsonBody(req);
      const spec = {
        ...(body?.chatId ? { chatId: String(body.chatId).trim() } : {}),
        ...(body?.workspaceId ? { workspaceId: String(body.workspaceId).trim() } : {}),
        ...(body?.cwd ? { cwd: String(body.cwd).trim() } : {}),
        ...(body?.provider ? { provider: String(body.provider).trim() } : {}),
        ...(body?.model ? { model: String(body.model).trim() } : {}),
        ...(body?.effort ? { effort: String(body.effort).trim() } : {}),
        ...(body?.permissionMode ? { permissionMode: String(body.permissionMode).trim() } : {}),
        ...(Number.isFinite(Number(body?.count)) && Number(body.count) > 0
          ? { count: Math.min(8, Math.floor(Number(body.count))) }
          : {}),
      };
      let scheduled = false;
      if (typeof collabChats.hintWarmWorkspace === "function") {
        try {
          const hintRes = collabChats.hintWarmWorkspace(spec);
          if (hintRes && typeof hintRes.then === "function") {
            scheduled = true;
            hintRes.catch((err) => {
              logger.warn?.(`[admin] pool prewarm failed: ${err?.message || err}`);
            });
          } else if (hintRes && typeof hintRes === "object") {
            scheduled = hintRes.scheduled !== undefined ? Boolean(hintRes.scheduled) : true;
          } else {
            scheduled = Boolean(hintRes);
          }
        } catch (err) {
          logger.warn?.(`[admin] pool prewarm failed: ${err?.message || err}`);
          scheduled = false;
        }
      }
      return sendJson(res, 200, { ok: true, scheduled });
    }

    if (method === "GET" && pathname === "/api/perf/metrics") {
      const rawWindowMs = urlObj.searchParams.get("windowMs");
      const parsedWindowMs = rawWindowMs !== null && rawWindowMs !== "" ? Number(rawWindowMs) : undefined;
      const summaryOpts =
        Number.isFinite(parsedWindowMs) && parsedWindowMs > 0 ? { windowMs: parsedWindowMs } : {};
      const turns =
        (typeof collabChats.getPerfSummary === "function" ? collabChats.getPerfSummary(summaryOpts) : null) ||
        perfMetrics.getSummary(summaryOpts);
      const pool =
        (typeof collabChats.getPoolStats === "function" ? collabChats.getPoolStats() : null) ||
        sessionPoolManager?.getStats?.() ||
        null;
      const sse = sseDeltaBus.getStats();
      const checkpoint =
        (typeof collabChats.getCheckpointStats === "function" ? collabChats.getCheckpointStats() : null) ||
        asyncCheckpointScheduler.getStats();
      const contextDelta =
        typeof collabChats.getContextDeltaStats === "function" ? collabChats.getContextDeltaStats() : null;
      return sendJson(res, 200, {
        ok: true,
        turns,
        pool,
        sse,
        checkpoint,
        contextDelta,
      });
    }

    if (method === "GET" && pathname === "/api/native-browser/events") {
      const forceAuth = Boolean(req._remoteReqOpts?.forceAuth);
      const auth = req._remoteAuth || remoteAuth.authenticateRequest(req, { forceAuth });
      const isLocalClient =
        Boolean(auth?.isLoopback) ||
        isTrustedLocalRequest(req, {
          allowLoopbackBypass: true,
          forceAuth,
        });
      const isAuthedRemote = Boolean(
        auth?.authenticated && (auth.method === "bearer" || auth.method === "cookie"),
      );
      if (!isLocalClient && !isAuthedRemote) {
        return sendJson(res, 403, {
          ok: false,
          error: "Forbidden: native browser event stream requires loopback or authenticated access",
          code: "NATIVE_BROWSER_FORBIDDEN",
        });
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res._remoteSessionId = auth?.session?.id || null;
      try {
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      } catch {
        try {
          res.destroy();
        } catch {}
        return;
      }
      nativeBrowserClients.add(res);
      const cleanup = () => {
        nativeBrowserClients.delete(res);
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }

    if (method === "POST" && pathname === "/api/native-browser/soft-lock") {
      const body = await readJsonBody(req);
      const outcome = browserStreamWsServer
        ? browserStreamWsServer.sendSoftLockCommand(body)
        : {
            ok: false,
            statusCode: 503,
            code: "NATIVE_STREAM_OFFLINE",
            error: "Mac 原生客户端未连接，无法执行隐私遮罩操作",
          };
      if (!outcome.ok) {
        return sendJson(res, outcome.statusCode || 503, {
          ok: false,
          code: outcome.code || "NATIVE_STREAM_OFFLINE",
          error: outcome.error || "Mac 原生客户端未连接，无法执行隐私遮罩操作",
        });
      }
      return sendJson(res, 200, {
        ok: true,
        ...outcome.command,
        nativeDisplayState: outcome.nativeDisplayState,
      });
    }

    if (method === "POST" && pathname === "/api/desktop-notify/test") {
      const isLocalClient = isTrustedLocalRequest(req, {
        allowLoopbackBypass: true,
        forceAuth: Boolean(req._remoteReqOpts?.forceAuth),
      });
      if (!isLocalClient) {
        return sendJson(res, 403, {
          ok: false,
          error: "Forbidden: desktop notify test endpoint requires trusted local loopback access",
          code: "DESKTOP_NOTIFY_TEST_FORBIDDEN",
        });
      }
      const body = await readJsonBody(req);
      const ts = Date.now();
      const itemId =
        String(body?.itemId || "").trim() ||
        `test-notify-${ts}-${crypto.randomBytes(3).toString("hex")}`;
      const result = notifyDesktop({
        title: String(body?.title || "").trim() || "Agent Workbench 测试通知",
        subtitle:
          body?.subtitle !== undefined ? String(body.subtitle).trim() : "系统通知联调验证",
        body:
          String(body?.body || "").trim() ||
          `收到此横幅说明原生通知链路正常（${new Date(ts).toLocaleTimeString("zh-CN", { hour12: false })}）`,
        chatId: String(body?.chatId || "").trim(),
        itemId,
      });
      return sendJson(res, 200, {
        ok: true,
        result,
        nativeBrowserClients: nativeBrowserClients.size,
        sseClients: sseClients.size,
      });
    }

    if (method === "POST" && pathname === "/api/bridge/start") {
      await bridge.start();
      refreshChannelSessions().catch(() => {});
      return sendJson(res, 200, { ok: true, status: getCombinedStatus() });
    }

    if (method === "POST" && pathname === "/api/bridge/stop") {
      await bridge.stop();
      return sendJson(res, 200, { ok: true, status: getCombinedStatus() });
    }

    if (method === "POST" && pathname === "/api/bridge/pause") {
      bridge.pause();
      return sendJson(res, 200, { ok: true, status: getCombinedStatus() });
    }

    if (method === "POST" && pathname === "/api/bridge/resume") {
      bridge.resume();
      return sendJson(res, 200, { ok: true, status: getCombinedStatus() });
    }

    if (method === "POST" && pathname === "/api/bridge/restart") {
      await bridge.stop();
      await bridge.start();
      refreshChannelSessions().catch(() => {});
      return sendJson(res, 200, { ok: true, status: getCombinedStatus() });
    }

    if (method === "POST" && pathname === "/api/dev/simulate-message") {
      if (!profile.isDev) {
        return sendJson(res, 403, { ok: false, error: "仅开发环境允许注入模拟消息" });
      }
      const body = await readJsonBody(req);
      const now = Date.now();
      const sessionId = String(body.rawMsg?.sessionId || body.sessionId || "").trim();
      if (!sessionId) {
        return sendJson(res, 400, { ok: false, error: "缺少 sessionId" });
      }
      const sessionTitle = String(body.sessionTitle || "").trim();
      if (sessionTitle) {
        sessionTitleMap.set(sessionId, sessionTitle);
        bridge._sessionTitleMap?.set?.(sessionId, sessionTitle);
      }

      let rawMsg = body.rawMsg && typeof body.rawMsg === "object" ? body.rawMsg : null;
      if (!rawMsg) {
        const senderId = String(body.senderId || "sim_bot_1");
        const senderName = String(body.senderName || "模拟机器人");
        const senderType = String(body.senderType || "BOT").toUpperCase();
        const text = String(body.text || "");
        const textData = [];
        if (Array.isArray(body.mentions) && body.mentions.length > 0) {
          for (const m of body.mentions) {
            if (!m) continue;
            textData.push({
              type: "mention",
              raw: String(m.raw || (m.name ? `@${m.name}` : "")),
              extra: {
                remindType: m.isAll ? 1 : 2,
                targetId: String(m.targetId || ""),
              },
            });
          }
          if (text && !/^\s/.test(text)) textData.push({ type: "text", raw: ` ${text}` });
          else if (text) textData.push({ type: "text", raw: text });
        } else {
          textData.push({ type: "text", raw: text });
        }
        rawMsg = {
          id: String(body.msgId || `sim_${now}_${Math.floor(Math.random() * 10000)}`),
          sessionId,
          date: Number(body.timestampMs || now + 1000),
          isSendByMe: Boolean(body.isSendByMe),
          _fromId: senderId,
          from: { type: senderType, displayName: senderName },
          content: { textData },
        };
      }

      const result = await bridge.handleRawMessage(rawMsg);
      return sendJson(res, 200, {
        ok: true,
        simulated: true,
        result,
        status: getCombinedStatus(),
      });
    }

    if (method === "GET" && pathname === "/api/audit") {
      const limit = Number(urlObj.searchParams.get("limit") || 200);
      const status = urlObj.searchParams.get("status") || "";
      const sessionId = urlObj.searchParams.get("sessionId") || "";
      const search = urlObj.searchParams.get("search") || "";
      const entries = getFilteredAuditEntriesForUi({ limit, status, sessionId, search });
      return sendJson(res, 200, { ok: true, entries });
    }

    if (method === "DELETE" && pathname === "/api/audit") {
      bridge.clearAuditEntries();
      return sendJson(res, 200, { ok: true });
    }

    const dispatchMatch = pathname.match(/^\/api\/audit\/([^/]+)\/dispatch$/);
    if (method === "POST" && dispatchMatch) {
      const auditId = decodeURIComponent(dispatchMatch[1]);
      const body = await readJsonBody(req);
      const extraInstruction = String(body.extraInstruction || "");
      // Run dispatch asynchronously if requested or await directly
      if (body.async) {
        bridge.dispatchAuditEntry(auditId, { extraInstruction }).catch((err) => {
          logger.error(`[admin] manual dispatch failed for ${auditId}: ${err.message}`);
        });
        return sendJson(res, 202, { ok: true, queued: true, auditId });
      }
      const result = await bridge.dispatchAuditEntry(auditId, { extraInstruction });
      return sendJson(res, 200, {
        ok: true,
        result,
        entry: formatAuditForUi(bridge.getAuditEntryById(auditId)),
      });
    }

    if (method === "GET" && pathname === "/api/threads") {
      return sendJson(res, 200, { ok: true, threads: buildThreadsPayload() });
    }

    const clearCooldownMatch = pathname.match(/^\/api\/threads\/([^/]+)\/clear-cooldown$/);
    if (method === "POST" && clearCooldownMatch) {
      const sid = decodeURIComponent(clearCooldownMatch[1]);
      const cleared = bridge.agentRunner?.clearHumanCooldown?.(sid) ?? false;
      auditRev++;
      return sendJson(res, 200, { ok: true, cleared, threads: buildThreadsPayload() });
    }

    const delConvMatch = pathname.match(/^\/api\/threads\/([^/]+)\/([^/]+)$/);
    if (method === "DELETE" && delConvMatch) {
      const sid = decodeURIComponent(delConvMatch[1]);
      const cid = decodeURIComponent(delConvMatch[2]);
      bridge.agentRunner?.removeThread?.(sid, cid);
      auditRev++;
      return sendJson(res, 200, { ok: true, threads: buildThreadsPayload() });
    }

    const delSessionMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (method === "DELETE" && delSessionMatch) {
      const sid = decodeURIComponent(delSessionMatch[1]);
      bridge.agentRunner?.clearSessionThreads?.(sid);
      auditRev++;
      return sendJson(res, 200, { ok: true, threads: buildThreadsPayload() });
    }

    // Unified Auto-Reply Chat endpoints (independent category + on-demand escalation to Collaboration Chat)
    if (method === "GET" && pathname === "/api/autoreply-chats") {
      const now = Date.now();
      if (
        !autoReplyEndpointCache ||
        autoReplyEndpointCache.rev !== auditRev ||
        now - autoReplyEndpointCache.builtAt >= 1000
      ) {
        const chats = buildAutoReplyChatsPayload();
        const rawBuf = Buffer.from(JSON.stringify({ ok: true, chats }), "utf8");
        autoReplyEndpointCache = {
          rev: auditRev,
          builtAt: now,
          etag: `W/"ar-${auditRev}-${++endpointCacheSeq}"`,
          rawBuf,
          gzBuf: undefined,
          brBuf: undefined,
          chats,
        };
      } else {
        titleSyncController.maybeSyncTitlesForChats(autoReplyEndpointCache.chats);
      }
      return sendCachedJsonEntry(req, res, 200, autoReplyEndpointCache);
    }

    const autoReplyEscalateMatch = pathname.match(/^\/api\/autoreply-chats\/([^/]+)\/escalate$/);
    if (method === "POST" && autoReplyEscalateMatch) {
      const sid = decodeURIComponent(autoReplyEscalateMatch[1]);
      const body = await readJsonBody(req);
      const auditEntry = body.auditId ? bridge.getAuditEntryById(String(body.auditId)) : null;
      const sessionEntries = getFilteredAuditEntriesForUi({ sessionId: sid, limit: 10 }).reverse();
      const latestChannelEntry = [...sessionEntries].reverse().find((e) => e.channel || e.bindingId || e.channelMeta);
      const matchedBinding = findChannelBindingForSession(sid);
      const resolvedChannel = String(
        body.channel || auditEntry?.channel || latestChannelEntry?.channel || matchedBinding?.channelId || "",
      ).trim();
      const resolvedBindingId = String(
        body.bindingId ||
          body.channelMeta?.bindingId ||
          auditEntry?.bindingId ||
          auditEntry?.channelMeta?.bindingId ||
          latestChannelEntry?.bindingId ||
          latestChannelEntry?.channelMeta?.bindingId ||
          matchedBinding?.binding?.bindingId ||
          "",
      ).trim();
      const resolvedBotName = String(
        body.botName ||
          body.channelMeta?.botName ||
          auditEntry?.botName ||
          auditEntry?.channelMeta?.botName ||
          latestChannelEntry?.botName ||
          latestChannelEntry?.channelMeta?.botName ||
          matchedBinding?.binding?.botName ||
          "",
      ).trim();
      const baseMetaEntry = auditEntry || latestChannelEntry;
      const resolvedHeader = String(
        body.channelHeader ||
          body.channelMeta?.header ||
          body.channelMeta?.channelHeader ||
          baseMetaEntry?.channelHeader ||
          baseMetaEntry?.channelMeta?.header ||
          "",
      ).trim();
      const resolvedQuestionId = String(
        body.questionId ||
          body.channelMeta?.questionId ||
          baseMetaEntry?.questionId ||
          baseMetaEntry?.channelMeta?.questionId ||
          "",
      ).trim();
      const resolvedSourceMessageId = String(
        body.sourceMessageId ||
          body.channelMeta?.sourceMessageId ||
          body.channelMeta?.messageId ||
          baseMetaEntry?.sourceMessageId ||
          baseMetaEntry?.channelMeta?.messageId ||
          baseMetaEntry?.msgId ||
          "",
      ).trim();
      const resolvedSenderUserName = String(
        body.senderUserName ||
          body.channelMeta?.senderUserName ||
          body.channelMeta?.source?.username ||
          baseMetaEntry?.senderUserName ||
          "",
      ).trim();
      const mergedChannelMeta = {
        ...(baseMetaEntry?.channelMeta && typeof baseMetaEntry.channelMeta === "object"
          ? baseMetaEntry.channelMeta
          : {}),
        ...(body.channelMeta && typeof body.channelMeta === "object" ? body.channelMeta : {}),
        ...(resolvedBindingId ? { bindingId: resolvedBindingId } : {}),
        ...(resolvedBotName ? { botName: resolvedBotName } : {}),
        ...(resolvedHeader ? { header: resolvedHeader } : {}),
        ...(resolvedQuestionId ? { questionId: resolvedQuestionId } : {}),
        ...(resolvedSourceMessageId ? { sourceMessageId: resolvedSourceMessageId } : {}),
        ...(resolvedSenderUserName ? { senderUserName: resolvedSenderUserName } : {}),
      };
      const chat = collabChats.createChatFromAutoReply({
        sessionId: sid,
        sessionTitle: body.sessionTitle || enrichSessionTitle(sid) || auditEntry?.senderName || sid,
        chatType: body.chatType || (sid.startsWith("4_") || sid.startsWith("2_") ? "group" : "dm"),
        auditEntry,
        recentMessages: sessionEntries,
        title: body.title || "",
        prompt: body.prompt || "",
        defaultCwd: body.defaultCwd || "",
        autoReplyOnComplete: Boolean(body.autoReplyOnComplete),
        initialRoles: Array.isArray(body.initialRoles) ? body.initialRoles : [],
        channel: resolvedChannel,
        channelMeta: Object.keys(mergedChannelMeta).length > 0 ? mergedChannelMeta : null,
      });
      return sendJson(res, 201, { ok: true, chat });
    }

    const autoReplySendMatch = pathname.match(/^\/api\/autoreply-chats\/([^/]+)\/send$/);
    if (method === "POST" && autoReplySendMatch) {
      const sid = decodeURIComponent(autoReplySendMatch[1]);
      const body = await readJsonBody(req);
      const mode = body.mode === "agent" ? "agent" : "direct";
      const text = String(body.text || "").trim();
      if (!text) return sendJson(res, 400, { ok: false, error: "发送内容不能为空" });

      const sendChannelOpts = {
        ...(body.channel ? { channel: String(body.channel).trim() } : {}),
        ...(body.bindingId || body.channelMeta?.bindingId
          ? { bindingId: String(body.bindingId || body.channelMeta?.bindingId).trim() }
          : {}),
        ...(body.channelMeta && typeof body.channelMeta === "object" ? { channelMeta: body.channelMeta } : {}),
      };

      if (mode === "agent") {
        if (body.async) {
          bridge.sendSessionAgentMessage(sid, text, sendChannelOpts).catch((err) => {
            logger.error(`[admin] autoreply agent send failed (${sid}): ${err.message}`);
          });
          return sendJson(res, 202, { ok: true, queued: true, sessionId: sid, mode });
        }
        const result = await bridge.sendSessionAgentMessage(sid, text, sendChannelOpts);
        return sendJson(res, 200, { ok: true, result, chats: buildAutoReplyChatsPayload() });
      }

      const result = await bridge.sendDirectMessage(sid, text, {
        refMsgId: body.refMsgId || null,
        source: "owner_direct_send",
        authorName: "主人直发",
        ...sendChannelOpts,
      });
      return sendJson(res, 200, { ok: true, result, chats: buildAutoReplyChatsPayload() });
    }

    if (method === "GET" && pathname === "/api/providers") {
      const forceRefresh =
        urlObj.searchParams.get("refresh") === "1" || urlObj.searchParams.get("refresh") === "true";
      if (forceRefresh) {
        cachedModels = null;
        cachedModelsAt = 0;
      }
      const { defaultProvider, providers } = await detectProviderViews({ forceRefresh });
      return sendJson(res, 200, { ok: true, defaultProvider, providers });
    }

    if (method === "POST" && pathname === "/api/providers/detect") {
      const body = await readJsonBody(req);
      const targetProviderId = String(body?.providerId || body?.id || "").trim().toLowerCase();
      const binPathOverride =
        body && Object.prototype.hasOwnProperty.call(body, "binPath")
          ? String(body.binPath || "").trim()
          : undefined;
      const codexHomeOverride =
        body && Object.prototype.hasOwnProperty.call(body, "codexHome")
          ? String(body.codexHome || "").trim()
          : undefined;
      const { defaultProvider, providers } = await detectProviderViews({
        forceRefresh: true,
        providerId: targetProviderId,
        binPathOverride,
        codexHomeOverride,
      });
      return sendJson(res, 200, { ok: true, defaultProvider, providers });
    }

    const providerActionMatch = pathname.match(/^\/api\/providers\/([^/]+)\/(connect|disconnect|default)$/);
    if (method === "POST" && providerActionMatch) {
      let providerId = "";
      try {
        providerId = decodeURIComponent(providerActionMatch[1]).trim().toLowerCase();
      } catch {
        return sendJson(res, 400, { ok: false, error: "无效的 CLI 引擎标识" });
      }
      const action = providerActionMatch[2];
      const body = await readJsonBody(req);
      const currentProvidersCfg = normalizeProvidersConfig(rawConfig?.providers);

      if (action === "connect") {
        const prevItem = currentProvidersCfg.items?.[providerId] || {};
        const candidateBinPath =
          body && Object.prototype.hasOwnProperty.call(body, "binPath")
            ? String(body.binPath || "").trim()
            : String(prevItem.binPath || "").trim();
        const candidateCodexHome =
          providerId === "codex"
            ? body && Object.prototype.hasOwnProperty.call(body, "codexHome")
              ? String(body.codexHome || "").trim()
              : String(prevItem.codexHome || "").trim()
            : undefined;

        const probed = await detectProviderViews({
          forceRefresh: true,
          providerId,
          binPathOverride: candidateBinPath,
          codexHomeOverride: candidateCodexHome,
        });
        const target = probed.providers.find((p) => p.id === providerId);
        if (!target) {
          return sendJson(res, 400, { ok: false, error: `不支持的本地 CLI 引擎: ${providerId}`, provider: null });
        }
        if (!target.available) {
          const detail = target.error || "可执行文件不存在或无法执行";
          const msg = candidateBinPath
            ? `未能检测到可用的 ${target.name}（自定义路径：${candidateBinPath}）：${detail}`
            : `未在本机检测到可用的 ${target.name}：${detail}`;
          return sendJson(res, 400, { ok: false, error: msg, provider: target });
        }

        const nextProvidersCfg = normalizeProvidersConfig(rawConfig?.providers);
        const explicitModel =
          body && Object.prototype.hasOwnProperty.call(body, "defaultModel")
            ? String(body.defaultModel || "").trim()
            : "";
        const explicitEffort =
          body && Object.prototype.hasOwnProperty.call(body, "defaultEffort")
            ? normalizeEffort(body.defaultEffort)
            : "";
        const prevCodexHome = providerId === "codex" ? String(prevItem.codexHome || "").trim() : "";
        const codexHomeChanged = providerId === "codex" && (candidateCodexHome || "") !== prevCodexHome;
        const prevModel = String(prevItem.defaultModel || "").trim();
        const targetModels = Array.isArray(target.models) ? target.models : [];
        const prevModelMatchesTarget =
          Boolean(prevModel) &&
          targetModels.some((m) => m && (m.id === prevModel || m.baseId === prevModel));
        const prevEffort = normalizeEffort(prevItem.defaultEffort || "");
        const keepPrevModel = Boolean(prevModel) && (!codexHomeChanged || prevModelMatchesTarget);
        const keepPrevEffort =
          Boolean(prevEffort) && (!codexHomeChanged || !prevModel || prevModelMatchesTarget);
        const nextDefaultModel =
          explicitModel ||
          (keepPrevModel ? prevModel : "") ||
          String(target.defaultModel || "").trim();
        const nextDefaultEffort =
          explicitEffort ||
          (keepPrevEffort ? prevEffort : "") ||
          normalizeEffort(target.defaultEffort || "");

        nextProvidersCfg.items[providerId] = {
          ...(nextProvidersCfg.items[providerId] || {}),
          enabled: true,
          binPath: candidateBinPath,
          ...(providerId === "codex" ? { codexHome: candidateCodexHome || "" } : {}),
          defaultModel: nextDefaultModel,
          defaultEffort: nextDefaultEffort,
          connectedAt: Date.now(),
        };
        if (body?.setAsDefault === true) {
          nextProvidersCfg.defaultProvider = providerId;
        }

        await saveAndReloadConfig({ ...rawConfig, providers: nextProvidersCfg });
        cachedModels = null;
        cachedModelsAt = 0;

        const aggregated = await buildAggregatedModelsResponse({ forceRefresh: true, providerFilter: "all" });
        const updatedProvider = aggregated.providers.find((p) => p.id === providerId) || target;
        return sendJson(res, 200, {
          ok: true,
          provider: updatedProvider,
          defaultProvider: aggregated.defaultProvider,
          providers: aggregated.providers,
          models: aggregated.models,
          config: redactConfigForClient(rawConfig),
        });
      }

      if (action === "disconnect") {
        if (providerId === "agy") {
          return sendJson(res, 400, { ok: false, error: "Antigravity (agy) 是内置主引擎，不可停用" });
        }
        const nextProvidersCfg = normalizeProvidersConfig(rawConfig?.providers);
        if (!defaultProviderRegistry.has(providerId) && !(providerId in (nextProvidersCfg.items || {}))) {
          return sendJson(res, 400, { ok: false, error: `不支持的本地 CLI 引擎: ${providerId}` });
        }
        nextProvidersCfg.items[providerId] = {
          ...(nextProvidersCfg.items[providerId] || {}),
          enabled: false,
        };
        if (nextProvidersCfg.defaultProvider === providerId) {
          nextProvidersCfg.defaultProvider = "agy";
        }

        await saveAndReloadConfig({ ...rawConfig, providers: nextProvidersCfg });
        cachedModels = null;
        cachedModelsAt = 0;

        const aggregated = await buildAggregatedModelsResponse({ forceRefresh: true, providerFilter: "all" });
        const updatedProvider = aggregated.providers.find((p) => p.id === providerId) || null;
        return sendJson(res, 200, {
          ok: true,
          provider: updatedProvider,
          defaultProvider: aggregated.defaultProvider,
          providers: aggregated.providers,
          models: aggregated.models,
          config: redactConfigForClient(rawConfig),
        });
      }

      if (action === "default") {
        const probed = await detectProviderViews({ forceRefresh: true });
        const target = probed.providers.find((p) => p.id === providerId);
        if (!target) {
          return sendJson(res, 400, { ok: false, error: `不支持的本地 CLI 引擎: ${providerId}` });
        }
        if (providerId !== "agy" && !target.connected) {
          return sendJson(res, 400, {
            ok: false,
            error: `${target.name} 尚未接入，请先一键接入后再设为默认引擎`,
          });
        }
        if (providerId !== "agy" && !target.available) {
          return sendJson(res, 400, {
            ok: false,
            error: `${target.name} 当前不可用，无法设为默认引擎：${target.error || "未检测到可执行文件"}`,
          });
        }

        const nextProvidersCfg = normalizeProvidersConfig(rawConfig?.providers);
        nextProvidersCfg.defaultProvider = providerId;
        await saveAndReloadConfig({ ...rawConfig, providers: nextProvidersCfg });

        const nextView = await detectProviderViews({ forceRefresh: false });
        return sendJson(res, 200, {
          ok: true,
          defaultProvider: nextView.defaultProvider,
          providers: nextView.providers,
          config: redactConfigForClient(rawConfig),
        });
      }
    }

    // Unified Inbox endpoints (actionable questions, approvals, MR attention, errors, failed automations)
    if (method === "GET" && pathname === "/api/inbox") {
      const includeDismissed =
        urlObj.searchParams.get("includeDismissed") === "1" ||
        urlObj.searchParams.get("includeDismissed") === "true";
      const snapshot = inboxAggregator.buildSnapshot({ includeDismissed });
      return sendJson(res, 200, { ok: true, ...snapshot });
    }

    if (method === "POST" && pathname === "/api/inbox/clear-dismissed") {
      const clearedCount = inboxAggregator.clearDismissed();
      inboxRev++;
      const snapshot = inboxAggregator.buildSnapshot();
      emitInboxNow(snapshot);
      scheduleStatusBroadcast();
      return sendJson(res, 200, { ok: true, clearedCount, ...snapshot });
    }

    if (method === "POST" && pathname === "/api/inbox/dismiss-batch") {
      const body = await readJsonBody(req);
      if (!Array.isArray(body?.itemIds)) {
        return sendJson(res, 400, { ok: false, error: "itemIds 必须为数组" });
      }
      const rawSnooze = body?.snoozeMs !== undefined ? Number(body.snoozeMs) : 0;
      const snoozeMs = Number.isFinite(rawSnooze) && rawSnooze > 0 ? rawSnooze : 0;
      const { dismissedIds, dismissedCount } = inboxAggregator.dismissMany(body.itemIds, { snoozeMs });
      inboxRev++;
      const snapshot = inboxAggregator.buildSnapshot();
      emitInboxNow(snapshot);
      scheduleStatusBroadcast();
      return sendJson(res, 200, { ok: true, dismissedIds, dismissedCount, ...snapshot });
    }

    if (method === "POST" && pathname === "/api/inbox/seen") {
      const body = await readJsonBody(req);
      const chatId = String(body?.chatId || "").trim();
      if (!chatId) {
        return sendJson(res, 400, { ok: false, error: "chatId 不能为空" });
      }
      const ts = body?.ts !== undefined && body?.ts !== null ? body.ts : undefined;
      const seenAt = inboxAggregator.markChatSeen(chatId, ts);
      inboxRev++;
      const snapshot = inboxAggregator.buildSnapshot();
      emitInboxNow(snapshot);
      scheduleStatusBroadcast();
      return sendJson(res, 200, { ok: true, chatId, seenAt, ...snapshot });
    }

    const inboxDismissMatch = pathname.match(/^\/api\/inbox\/([^/]+)\/dismiss$/);
    if (method === "POST" && inboxDismissMatch) {
      let itemId = "";
      try {
        itemId = decodeURIComponent(inboxDismissMatch[1]).trim();
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid inbox itemId encoding" });
      }
      if (!itemId) {
        return sendJson(res, 400, { ok: false, error: "itemId 不能为空" });
      }
      const body = await readJsonBody(req);
      const rawSnooze = body?.snoozeMs !== undefined ? Number(body.snoozeMs) : 0;
      const snoozeMs = Number.isFinite(rawSnooze) && rawSnooze > 0 ? rawSnooze : 0;
      const dismissed = inboxAggregator.dismiss(itemId, { snoozeMs });
      inboxRev++;
      const snapshot = inboxAggregator.buildSnapshot();
      emitInboxNow(snapshot);
      scheduleStatusBroadcast();
      return sendJson(res, 200, { ok: true, itemId, dismissed, ...snapshot });
    }

    const inboxUndismissMatch = pathname.match(/^\/api\/inbox\/([^/]+)\/undismiss$/);
    if (method === "POST" && inboxUndismissMatch) {
      let itemId = "";
      try {
        itemId = decodeURIComponent(inboxUndismissMatch[1]).trim();
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid inbox itemId encoding" });
      }
      if (!itemId) {
        return sendJson(res, 400, { ok: false, error: "itemId 不能为空" });
      }
      const undismissed = inboxAggregator.undismiss(itemId);
      inboxRev++;
      const snapshot = inboxAggregator.buildSnapshot();
      emitInboxNow(snapshot);
      scheduleStatusBroadcast();
      return sendJson(res, 200, { ok: true, itemId, undismissed, ...snapshot });
    }

    // Generic Scheduled Tasks & Automation Engine endpoints
    if (method === "GET" && pathname === "/api/automations") {
      return sendJson(res, 200, {
        ok: true,
        tasks: automationStore.list(),
        activeCount: automationStore.getActiveCount(),
        runner: typeof automationRunner.getStatus === "function" ? automationRunner.getStatus() : null,
      });
    }

    if (method === "POST" && pathname === "/api/automations") {
      const body = await readJsonBody(req);
      const task = automationStore.create(body);
      return sendJson(res, 201, {
        ok: true,
        task,
        activeCount: automationStore.getActiveCount(),
      });
    }

    const autoRunsMatch = pathname.match(/^\/api\/automations\/([^/]+)\/runs$/);
    if (method === "GET" && autoRunsMatch) {
      const autoId = decodeURIComponent(autoRunsMatch[1]);
      const existing = automationStore.get(autoId);
      if (!existing) {
        return sendJson(res, 404, { ok: false, error: `定时任务不存在: ${autoId}` });
      }
      const limitRaw = urlObj.searchParams.get("limit");
      const limit = limitRaw !== null && limitRaw !== "" ? Number(limitRaw) : 100;
      const runs = automationStore.listRuns(autoId, { limit });
      return sendJson(res, 200, { ok: true, taskId: autoId, runs });
    }

    const autoActionMatch = pathname.match(/^\/api\/automations\/([^/]+)\/(run|toggle)$/);
    if (method === "POST" && autoActionMatch) {
      const autoId = decodeURIComponent(autoActionMatch[1]);
      const action = autoActionMatch[2];
      const body = await readJsonBody(req);
      if (action === "toggle") {
        const enabled = body?.enabled === undefined ? undefined : Boolean(body.enabled);
        const task = automationStore.toggle(autoId, enabled);
        return sendJson(res, 200, {
          ok: true,
          task,
          activeCount: automationStore.getActiveCount(),
        });
      }
      if (action === "run") {
        if (body?.async === true) {
          if (!automationStore.get(autoId)) {
            return sendJson(res, 404, { ok: false, error: `定时任务不存在: ${autoId}` });
          }
          automationRunner.runNow(autoId).catch((err) => {
            logger.warn(`[admin] async automation run failed (${autoId}): ${err.message}`);
          });
          return sendJson(res, 202, { ok: true, queued: true, taskId: autoId });
        }
        const result = await automationRunner.runNow(autoId);
        return sendJson(res, 200, {
          ok: true,
          ...result,
          activeCount: automationStore.getActiveCount(),
        });
      }
    }

    const autoSingleMatch = pathname.match(/^\/api\/automations\/([^/]+)$/);
    if (autoSingleMatch) {
      const autoId = decodeURIComponent(autoSingleMatch[1]);
      if (method === "GET") {
        const task = automationStore.get(autoId);
        if (!task) return sendJson(res, 404, { ok: false, error: `定时任务不存在: ${autoId}` });
        return sendJson(res, 200, { ok: true, task });
      }
      if (method === "PUT" || method === "PATCH") {
        const body = await readJsonBody(req);
        const task = automationStore.update(autoId, body);
        return sendJson(res, 200, {
          ok: true,
          task,
          activeCount: automationStore.getActiveCount(),
        });
      }
      if (method === "DELETE") {
        const deleted = automationStore.delete(autoId);
        return sendJson(res, 200, {
          ok: true,
          deleted,
          activeCount: automationStore.getActiveCount(),
        });
      }
    }

    // Extensions Center (Skills / Rules / MCP / Hooks) & Custom Slash Prompt Templates
    if (method === "GET" && pathname === "/api/extensions") {
      const cwd = String(urlObj.searchParams.get("cwd") || "").trim();
      const data = extensionsManager.listAll({ cwd });
      return sendJson(res, 200, { ok: true, ...data });
    }

    if (pathname === "/api/extensions/file") {
      if (method === "GET") {
        const targetPath = String(urlObj.searchParams.get("path") || "").trim();
        const cwd = String(urlObj.searchParams.get("cwd") || "").trim();
        if (!targetPath) {
          return sendJson(res, 400, { ok: false, error: "缺少 path 参数" });
        }
        const file = extensionsManager.readFileSafe(targetPath, { cwd });
        return sendJson(res, 200, { ok: true, ...file });
      }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const targetPath = String(body?.path || "").trim();
        if (!targetPath) {
          return sendJson(res, 400, { ok: false, error: "缺少 path 参数" });
        }
        if (typeof body?.content !== "string") {
          return sendJson(res, 400, { ok: false, error: "缺少字符串类型 content 参数" });
        }
        const file = extensionsManager.writeFileSafe(targetPath, body.content, {
          cwd: String(body?.cwd || "").trim(),
        });
        return sendJson(res, 200, { ok: true, ...file });
      }
    }

    if (method === "POST" && pathname === "/api/extensions/mcp/toggle") {
      const body = await readJsonBody(req);
      const name = String(body?.name || "").trim();
      if (!name) {
        return sendJson(res, 400, { ok: false, error: "缺少 MCP 服务 name 参数" });
      }
      if (typeof body?.enabled !== "boolean") {
        return sendJson(res, 400, { ok: false, error: "enabled 必须为布尔值" });
      }
      const server = extensionsManager.toggleMcpServer(name, body.enabled, {
        cwd: String(body?.cwd || "").trim(),
        configPath: String(body?.configPath || "").trim(),
      });
      return sendJson(res, 200, { ok: true, server });
    }

    if (pathname === "/api/extensions/templates") {
      if (method === "GET") {
        return sendJson(res, 200, { ok: true, templates: extensionsManager.listTemplates() });
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const isUpdate = Boolean(body?.id && extensionsManager.listTemplates().some((t) => t.id === body.id));
        const template = extensionsManager.saveTemplate(body);
        return sendJson(res, isUpdate ? 200 : 201, {
          ok: true,
          template,
          templates: extensionsManager.listTemplates(),
        });
      }
    }

    const extTplDeleteMatch = pathname.match(/^\/api\/extensions\/templates\/([^/]+)$/);
    if (method === "DELETE" && extTplDeleteMatch) {
      const tplId = decodeURIComponent(extTplDeleteMatch[1]);
      const deleted = extensionsManager.deleteTemplate(tplId);
      return sendJson(res, 200, {
        ok: true,
        deleted,
        templates: extensionsManager.listTemplates(),
      });
    }

    // Models discovery & Attachments endpoints (T3 Code Composer)
    if (method === "GET" && pathname === "/api/models") {
      const force =
        urlObj.searchParams.get("refresh") === "1" || urlObj.searchParams.get("refresh") === "true";
      const providerFilter = String(urlObj.searchParams.get("provider") || "all").trim().toLowerCase() || "all";
      const aggregated = await buildAggregatedModelsResponse({
        forceRefresh: force,
        providerFilter,
      });
      return sendJson(res, 200, {
        ok: true,
        defaultProvider: aggregated.defaultProvider,
        models: aggregated.models,
        providers: aggregated.providers,
      });
    }

    if (method === "POST" && pathname === "/api/attachments") {
      const body = await readJsonBody(req, 24 * 1024 * 1024);
      const attachDir = path.join(rootDir, "state", "attachments");
      fs.mkdirSync(attachDir, { recursive: true });
      const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      // Local path / folder attachment (in-place reference, zero copy)
      if (body.localPath) {
        const rawLocal = String(body.localPath || "").trim().replace(/^~(?=\/|$)/, process.env.HOME || "");
        const resolved = path.resolve(rawLocal);
        if (!fs.existsSync(resolved)) {
          return sendJson(res, 400, { ok: false, error: `本地路径不存在: ${rawLocal}` });
        }
        const stat = fs.statSync(resolved);
        const isDir = stat.isDirectory();
        const mimeType = isDir ? "inode/directory" : guessMimeFromExt(resolved);
        const kind = isDir ? "folder" : mimeType.startsWith("image/") ? "image" : "file";
        const meta = {
          id,
          name: path.basename(resolved) || resolved,
          kind,
          mimeType,
          size: isDir ? 0 : stat.size,
          path: resolved,
          url: isDir ? "" : `/api/attachments/${encodeURIComponent(id)}`,
          lines: 0,
          localRef: true,
        };
        fs.writeFileSync(path.join(attachDir, `${id}.meta.json`), JSON.stringify(meta, null, 2), "utf8");
        return sendJson(res, 201, { ok: true, attachment: meta });
      }

      // Base64 binary (images/files) OR large text auto-attachment
      const rawName = String(body.name || "attachment.txt").trim();
      const safeBase = rawName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_").slice(0, 80) || "attachment";
      const filePath = path.join(attachDir, `${id}_${safeBase}`);
      let buf;
      let lines = 0;
      let mimeType = String(body.mimeType || "").trim() || guessMimeFromExt(safeBase);
      let kind = "file";

      if (typeof body.textContent === "string") {
        buf = Buffer.from(body.textContent, "utf8");
        lines = body.textContent.split(/\r?\n/).length;
        mimeType = mimeType || "text/plain; charset=utf-8";
        kind = "text";
      } else if (typeof body.dataBase64 === "string" && body.dataBase64.trim()) {
        const cleaned = body.dataBase64.replace(/^data:[^;]+;base64,/, "");
        buf = Buffer.from(cleaned, "base64");
        kind = mimeType.startsWith("image/") ? "image" : "file";
      } else {
        return sendJson(res, 400, { ok: false, error: "缺少附件内容 (dataBase64 / textContent / localPath)" });
      }

      fs.writeFileSync(filePath, buf);
      const meta = {
        id,
        name: rawName,
        kind,
        mimeType,
        size: buf.length,
        path: filePath,
        url: `/api/attachments/${encodeURIComponent(id)}`,
        lines,
      };
      fs.writeFileSync(path.join(attachDir, `${id}.meta.json`), JSON.stringify(meta, null, 2), "utf8");
      return sendJson(res, 201, { ok: true, attachment: meta });
    }

    const attGetMatch = pathname.match(/^\/api\/attachments\/([^/]+)$/);
    if ((method === "GET" || method === "HEAD") && attGetMatch) {
      const id = decodeURIComponent(attGetMatch[1]);
      if (!/^att_[a-zA-Z0-9_-]+$/.test(id)) {
        return sendJson(res, 400, { ok: false, error: "Invalid attachment id" });
      }
      const metaPath = path.join(rootDir, "state", "attachments", `${id}.meta.json`);
      let meta;
      try {
        meta = JSON.parse(await fs.promises.readFile(metaPath, "utf8"));
      } catch {
        return sendJson(res, 404, { ok: false, error: "Attachment not found" });
      }
      if (!meta?.path) {
        return sendJson(res, 404, { ok: false, error: "Attachment file unavailable" });
      }
      await serveFileWithRange(req, res, meta.path, {
        mimeType: meta.mimeType || guessMimeFromExt(meta.path),
        cacheControl: "public, max-age=86400",
      });
      return;
    }

    // Global conversation search across Collaboration Chats and Auto-Reply External Sessions
    if (method === "GET" && pathname === "/api/search") {
      const query = urlObj.searchParams.get("q") || "";
      const scope = urlObj.searchParams.get("scope") || "all";
      const kind = urlObj.searchParams.get("kind") || "all";
      const includeArchived = urlObj.searchParams.get("includeArchived") !== "false";
      const limitRaw = urlObj.searchParams.get("limit");
      const maxSnippetsRaw = urlObj.searchParams.get("maxSnippets");
      const allAudit = getFilteredAuditEntriesForUi({ limit: Number.MAX_SAFE_INTEGER });
      const autoReplyChats = buildAutoReplyChatsPayload({ auditNewestFirst: allAudit });
      const searchChats =
        typeof collabChats.getRawChatsForSearch === "function"
          ? collabChats.getRawChatsForSearch({ includeArchived: true })
          : collabChats.listChats({ includeArchived: true });
      const payload = searchConversations({
        collabChats: searchChats,
        autoReplyChats,
        auditEntries: allAudit,
        query,
        scope,
        kind,
        includeArchived,
        limit: limitRaw !== null && limitRaw !== "" ? Number(limitRaw) : 30,
        maxSnippets: maxSnippetsRaw !== null && maxSnippetsRaw !== "" ? Number(maxSnippetsRaw) : 3,
      });
      return sendJson(res, 200, payload);
    }

    // Workspaces endpoints (Multi-folder Workspace groups for Collaboration Chats)
    if (method === "GET" && pathname === "/api/workspaces") {
      const wsList = workspaceStore.list();
      const wsSig = `${workspacesRev}|${wsList.length}`;
      if (!workspacesEndpointCache || workspacesEndpointCache.sig !== wsSig) {
        const rawBuf = Buffer.from(JSON.stringify({ ok: true, workspaces: wsList }), "utf8");
        workspacesEndpointCache = {
          sig: wsSig,
          etag: `W/"ws-${workspacesRev}-${wsList.length}-${++endpointCacheSeq}"`,
          rawBuf,
          gzBuf: undefined,
          brBuf: undefined,
        };
      }
      return sendCachedJsonEntry(req, res, 200, workspacesEndpointCache);
    }

    if (method === "POST" && pathname === "/api/workspaces") {
      const body = await readJsonBody(req);
      const workspace = workspaceStore.create({
        name: body.name,
        folders: body.folders,
        color: body.color,
        instructions: body.instructions,
        defaultModel: body.defaultModel,
        defaultEffort: body.defaultEffort,
        defaultPermissionMode: body.defaultPermissionMode,
        defaultPreviewCommand: body.defaultPreviewCommand,
        envVars: body.envVars,
      });
      return sendJson(res, 201, {
        ok: true,
        workspace,
        workspaces: workspaceStore.list(),
      });
    }

    if (method === "POST" && pathname === "/api/workspaces/pick-folder") {
      const isLocalClient = isTrustedLocalRequest(req, {
        allowLoopbackBypass: true,
        forceAuth: Boolean(req._remoteReqOpts?.forceAuth),
      });
      if (!isLocalClient) {
        return sendJson(res, 403, {
          ok: false,
          error: "当前为远程访问，无法呼起宿主机本地目录选择框，请手动输入路径",
        });
      }
      if (runtimePlatform !== "darwin") {
        return sendJson(res, 501, {
          ok: false,
          error: "原生目录选择仅支持本机 macOS，请手动输入路径",
        });
      }
      const picked = await pickFoldersFn({ req });
      if (picked?.canceled) {
        return sendJson(res, 200, { ok: true, canceled: true, paths: [] });
      }
      const paths = normalizeWorkspaceFolders(Array.isArray(picked?.paths) ? picked.paths : []);
      return sendJson(res, 200, { ok: true, paths });
    }

    const wsFoldersMatch = pathname.match(/^\/api\/workspaces\/([^/]+)\/folders$/);
    if (wsFoldersMatch) {
      const wsId = decodeURIComponent(wsFoldersMatch[1]);
      if (method === "POST") {
        const body = await readJsonBody(req);
        const incoming = [];
        if (typeof body.path === "string" && body.path.trim()) incoming.push(body.path);
        if (Array.isArray(body.paths)) incoming.push(...body.paths);
        const prevFolders = workspaceStore.get(wsId)?.folders || [];
        const workspace = workspaceStore.addFolders(wsId, incoming);
        if (
          prevFolders.length !== workspace.folders.length ||
          prevFolders.some((p, i) => p !== workspace.folders[i])
        ) {
          collabChats.onWorkspaceFoldersChanged(wsId);
        }
        return sendJson(res, 200, {
          ok: true,
          workspace,
          workspaces: workspaceStore.list(),
        });
      }
      if (method === "DELETE") {
        const body = await readJsonBody(req);
        const targetPath =
          (typeof body.path === "string" && body.path.trim() ? body.path : "") ||
          String(urlObj.searchParams.get("path") || "").trim();
        const prevFolders = workspaceStore.get(wsId)?.folders || [];
        const workspace = workspaceStore.removeFolder(wsId, targetPath);
        if (
          prevFolders.length !== workspace.folders.length ||
          prevFolders.some((p, i) => p !== workspace.folders[i])
        ) {
          collabChats.onWorkspaceFoldersChanged(wsId);
        }
        return sendJson(res, 200, {
          ok: true,
          workspace,
          workspaces: workspaceStore.list(),
        });
      }
    }

    const wsSingleMatch = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
    if (wsSingleMatch) {
      const wsId = decodeURIComponent(wsSingleMatch[1]);
      if (method === "GET") {
        const workspace = workspaceStore.get(wsId);
        if (!workspace) return sendJson(res, 404, { ok: false, error: `工作区不存在: ${wsId}` });
        return sendJson(res, 200, { ok: true, workspace });
      }
      if (method === "PATCH" || method === "PUT") {
        const body = await readJsonBody(req);
        const prevFolders = workspaceStore.get(wsId)?.folders || [];
        const workspace = workspaceStore.update(wsId, body);
        const foldersChanged =
          prevFolders.length !== workspace.folders.length ||
          prevFolders.some((p, i) => p !== workspace.folders[i]);
        if (foldersChanged) {
          collabChats.onWorkspaceFoldersChanged(wsId);
        }
        return sendJson(res, 200, {
          ok: true,
          workspace,
          workspaces: workspaceStore.list(),
        });
      }
      if (method === "DELETE") {
        if (!workspaceStore.has(wsId)) {
          return sendJson(res, 404, { ok: false, error: `工作区不存在: ${wsId}` });
        }
        collabChats.clearWorkspaceFromChats(wsId);
        workspaceStore.delete(wsId);
        const workspaces = workspaceStore.list();
        broadcastSse("chats_updated", {
          reason: "workspace_deleted",
          workspaceId: wsId,
          chats: collabChats.listChats({ includeArchived: true }),
        });
        return sendJson(res, 200, {
          ok: true,
          workspaces,
        });
      }
    }

    // Collaboration Chats endpoints (Multi-Role Group Chats with per-chat Moderator)
    if (method === "GET" && pathname === "/api/usage/summary") {
      const sp = urlObj.searchParams;
      const summary = usageLedger.querySummary({
        range: sp.get("range") || "24h",
        bucket: sp.get("bucket") || "",
        kinds: sp.get("kinds") || "non_cache_read",
        provider: sp.get("provider") || "",
        model: sp.get("model") || "",
        project: sp.get("project") || "",
      });
      return sendJson(res, 200, { ok: true, ...summary });
    }

    const usageChatMatch = pathname.match(/^\/api\/usage\/chats\/([^/]+)$/);
    if (method === "GET" && usageChatMatch) {
      const chatId = decodeURIComponent(usageChatMatch[1]);
      return sendJson(res, 200, { ok: true, ...usageLedger.queryChatDetail(chatId) });
    }

    if (method === "GET" && pathname === "/api/quotas") {
      return sendJson(res, 200, quotaCollector.getSnapshot());
    }
    if (method === "POST" && pathname === "/api/quotas/refresh") {
      const body = await readJsonBody(req);
      const snap = await quotaCollector.refresh({
        provider: typeof body?.provider === "string" ? body.provider.trim().toLowerCase() : "",
        occasion: typeof body?.occasion === "string" && body.occasion.trim() ? body.occasion.trim() : "manual",
      });
      return sendJson(res, 200, snap);
    }
    if (method === "PUT" && pathname === "/api/quotas/preferences") {
      const body = await readJsonBody(req);
      const displayMode = body?.displayMode !== undefined ? body.displayMode : body?.mode;
      const preferences = quotaCollector.updatePreferences({
        ...(displayMode !== undefined ? { displayMode } : {}),
        ...(body?.claudeHomes !== undefined ? { claudeHomes: body.claudeHomes } : {}),
        ...(body?.codexHomes !== undefined ? { codexHomes: body.codexHomes } : {}),
        ...(body?.statusPageEnabled !== undefined ? { statusPageEnabled: body.statusPageEnabled } : {}),
      });
      return sendJson(res, 200, { ok: true, preferences });
    }
    if (method === "POST" && pathname === "/api/quotas/status-line") {
      const body = await readJsonBody(req);
      const result = quotaCollector.recordStatusLineReport(body);
      return sendJson(res, result?.ok ? 200 : 400, result);
    }

    if (method === "GET" && pathname === "/api/hooks") {
      return sendJson(res, 200, {
        ok: true,
        hooks: standardHooks.listHooks(),
        supportedEvents: STANDARD_HOOK_EVENTS,
        mcp: localMcpSocket.getStatus(),
      });
    }
    if (method === "POST" && pathname === "/api/hooks/refresh") {
      return sendJson(res, 200, {
        ok: true,
        hooks: standardHooks.refresh(),
        supportedEvents: STANDARD_HOOK_EVENTS,
        mcp: localMcpSocket.getStatus(),
      });
    }
    if (method === "POST" && pathname === "/api/hooks/webhook") {
      const body = await readJsonBody(req);
      try {
        const hook = standardHooks.addWebhook(body || {});
        return sendJson(res, 201, { ok: true, hook });
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, code: err?.code || "HOOK_ERROR", error: err.message });
      }
    }
    const hookTestMatch = pathname.match(/^\/api\/hooks\/([^/]+)\/test$/);
    if (method === "POST" && hookTestMatch) {
      const hookId = decodeURIComponent(hookTestMatch[1]);
      const body = await readJsonBody(req);
      try {
        const result = await standardHooks.testHook(hookId, body?.payload && typeof body.payload === "object" ? body.payload : {});
        return sendJson(res, 200, { ...result, ok: Boolean(result.ok) });
      } catch (err) {
        return sendJson(res, err?.statusCode || 404, { ok: false, code: err?.code || "HOOK_ERROR", error: err.message });
      }
    }
    const hookItemMatch = pathname.match(/^\/api\/hooks\/([^/]+)$/);
    if ((method === "PUT" || method === "DELETE") && hookItemMatch) {
      const hookId = decodeURIComponent(hookItemMatch[1]);
      try {
        if (method === "PUT") {
          const body = await readJsonBody(req);
          return sendJson(res, 200, { ok: true, hook: standardHooks.updateHook(hookId, body || {}) });
        }
        return sendJson(res, 200, { ok: true, ...standardHooks.removeHook(hookId) });
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, code: err?.code || "HOOK_ERROR", error: err.message });
      }
    }

    if (method === "GET" && pathname === "/api/composer/catalog") {
      const sp = urlObj.searchParams;
      const chatId = String(sp.get("chatId") || "").trim();
      let cwd = String(sp.get("cwd") || "").trim();
      if (!cwd && chatId) {
        const rawChat = collabChats.getRawChat?.(chatId);
        cwd = String(rawChat?.defaultCwd || (rawChat ? collabChats.getEffectiveCwd?.(rawChat) : "") || "").trim();
      }
      const catalog = buildComposerCatalog({
        extensionsManager,
        cwd,
        query: sp.get("query") || "",
        kind: sp.get("kind") || "",
        limit: Number(sp.get("limit")) || 200,
      });
      return sendJson(res, 200, { ok: true, ...catalog });
    }
    const resolveComposerContextPayload = async (req, res, { chatId = "", cwd = "" } = {}) => {
      const body = await readJsonBody(req);
      const rawKind = String(body?.kind || body?.type || "").trim().toLowerCase();
      const kind = rawKind === "file" ? "file_range" : rawKind;
      const params = body?.params && typeof body.params === "object" ? { ...body.params } : { ...(body || {}) };
      if (body?.ref && !params.ref) params.ref = body.ref;
      const resolvedCwd = String(cwd || "").trim();
      try {
        const resolved = await resolveDynamicContext({
          kind,
          cwd: resolvedCwd,
          chatId,
          params,
          terminalManager,
          browserBridge,
          browserWatcher,
        });
        const item = resolved?.item && typeof resolved.item === "object" ? resolved.item : resolved;
        return sendJson(res, 200, { ok: true, ...item, item, context: item });
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, error: err.message });
      }
    };
    if (method === "POST" && pathname === "/api/composer/context") {
      const reqCloneBody = await readJsonBody(req);
      const cwd = String(reqCloneBody?.cwd || reqCloneBody?.params?.cwd || "").trim();
      if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        return sendJson(res, 400, { ok: false, error: "需要提供合法且存在的工作区目录 cwd" });
      }
      const rawKind = String(reqCloneBody?.kind || reqCloneBody?.type || "").trim().toLowerCase();
      const kind = rawKind === "file" ? "file_range" : rawKind;
      const params =
        reqCloneBody?.params && typeof reqCloneBody.params === "object"
          ? { ...reqCloneBody.params }
          : { ...(reqCloneBody || {}) };
      if (reqCloneBody?.ref && !params.ref) params.ref = reqCloneBody.ref;
      try {
        const resolved = await resolveDynamicContext({
          kind,
          cwd,
          chatId: "",
          params,
          terminalManager,
          browserBridge,
          browserWatcher,
        });
        const item = resolved?.item && typeof resolved.item === "object" ? resolved.item : resolved;
        return sendJson(res, 200, { ok: true, ...item, item, context: item });
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, error: err.message });
      }
    }
    const composerCtxMatch = pathname.match(/^\/api\/chats\/([^/]+)\/composer\/context$/);
    if (method === "POST" && composerCtxMatch) {
      const chatId = decodeURIComponent(composerCtxMatch[1]);
      const rawChat = collabChats.getRawChat?.(chatId);
      if (!rawChat) return sendJson(res, 404, { ok: false, error: `Chat not found: ${chatId}` });
      return resolveComposerContextPayload(req, res, {
        chatId,
        cwd: collabChats.getEffectiveCwd?.(rawChat) || rawChat.defaultCwd || "",
      });
    }

    if (method === "GET" && pathname === "/api/capabilities") {
      return sendJson(res, 200, {
        ok: true,
        capabilities: listProviderCapabilities(),
        matrix: buildCapabilityMatrix(),
      });
    }

    if (method === "GET" && pathname === "/api/sync/changes") {
      const sp = urlObj.searchParams;
      const rawSince = String(sp.get("since") || "").trim();
      const rawScope = String(sp.get("scope") || "light").trim().toLowerCase();
      const scope = rawScope === "full" || rawScope === "list" ? rawScope : "light";
      const activeChatId = String(sp.get("activeChatId") || "").trim();
      const rawBase = String(sp.get("baseVersion") || "").trim();
      const rawSeq = sp.get("changeSequence");

      if (!rawSince && !rawBase) {
        return sendJson(res, 200, {
          ok: true,
          resetRequired: false,
          upToDate: true,
          tooLarge: false,
          notifyRevisionOnly: false,
          changes: [],
          cursor: cursorChangeLog.getCursor(),
          scope,
        });
      }

      let cursorInput = null;
      if (rawBase) {
        cursorInput = { baseVersion: rawBase, changeSequence: Number(rawSeq ?? 0) };
      } else if (rawSince.startsWith("{")) {
        try {
          cursorInput = JSON.parse(rawSince);
        } catch {
          cursorInput = null;
        }
      } else {
        const sepIdx = rawSince.lastIndexOf(":");
        if (sepIdx > 0) {
          cursorInput = {
            baseVersion: rawSince.slice(0, sepIdx),
            changeSequence: Number(rawSince.slice(sepIdx + 1)),
          };
        }
      }

      const delta = cursorChangeLog.readSince(cursorInput || {});
      if (delta.resetRequired) {
        return sendJson(res, 410, {
          ok: false,
          resetRequired: true,
          reason: delta.reason,
          cursor: delta.cursor,
        });
      }
      if (delta.tooLarge) {
        return sendJson(res, 200, {
          ok: true,
          resetRequired: false,
          tooLarge: true,
          notifyRevisionOnly: true,
          latestRevision: delta.latestRevision,
          cursor: delta.cursor,
        });
      }
      const changes = (delta.changes || []).map((entry) =>
        entry?.chat && scope !== "full"
          ? { ...entry, chat: projectChatListForScope([entry.chat], { scope, activeChatId })[0] }
          : entry,
      );
      return sendJson(res, 200, {
        ok: true,
        resetRequired: false,
        upToDate: Boolean(delta.upToDate),
        tooLarge: false,
        notifyRevisionOnly: false,
        changes,
        cursor: delta.cursor,
        scope,
      });
    }

    if (method === "GET" && pathname === "/api/chats") {
      const includeArchived = urlObj.searchParams.get("includeArchived") !== "false";
      const summaryMode =
        urlObj.searchParams.get("summary") === "1" ||
        urlObj.searchParams.get("summary") === "true" ||
        urlObj.searchParams.get("view") === "summary";
      const rawScope = String(urlObj.searchParams.get("scope") || "full").trim().toLowerCase();
      const scope = rawScope === "light" || rawScope === "list" ? rawScope : "full";
      const activeChatId = String(urlObj.searchParams.get("activeChatId") || "").trim();
      const fp = computeLiveChatsFingerprint();
      const cacheKey = `${includeArchived ? 1 : 0}:${summaryMode ? 1 : 0}:${scope}:${activeChatId}`;
      if (fp !== null) {
        const cached = chatsEndpointCache.get(cacheKey);
        if (cached && cached.sig === fp) {
          return sendCachedJsonEntry(req, res, 200, cached);
        }
      }
      const includeTimeline = scope === "light" ? true : !summaryMode && scope === "full";
      const rawChats = collabChats.listChats({ includeArchived, includeTimeline });
      const chats =
        scope === "light" || scope === "list"
          ? projectChatListForScope(rawChats, { scope, activeChatId })
          : summaryMode
            ? rawChats.map(toSummaryChat)
            : rawChats;
      const bodyObj = {
        ok: true,
        chats,
        roleTemplates: Object.values(ROLE_TEMPLATES),
        summary: collabChats.getSummary(),
      };
      if (fp !== null) {
        const rawBuf = Buffer.from(JSON.stringify(bodyObj), "utf8");
        const entry = {
          sig: fp,
          etag: `W/"chats-${cacheKey}-${chatsRev}-${++endpointCacheSeq}"`,
          rawBuf,
          gzBuf: undefined,
          brBuf: undefined,
        };
        chatsEndpointCache.set(cacheKey, entry);
        return sendCachedJsonEntry(req, res, 200, entry);
      }
      return sendJson(res, 200, bodyObj);
    }

    if (method === "POST" && pathname === "/api/chats") {
      const body = await readJsonBody(req);
      const initialChatRefs = Array.isArray(body.initialChatRefs)
        ? body.initialChatRefs
        : Array.isArray(body.chatRefs)
          ? body.chatRefs
          : [];
      const rawPermMode = body.permissionMode !== undefined && body.permissionMode !== null
        ? String(body.permissionMode).trim()
        : "";
      let permissionMode = "";
      if (rawPermMode) {
        const normalized = normalizePermissionMode(rawPermMode, "");
        if (!normalized || !PERMISSION_MODES.includes(normalized)) {
          return sendJson(res, 400, {
            ok: false,
            error: `permissionMode 仅支持 readonly | safe_auto | full_auto，收到: ${rawPermMode}`,
          });
        }
        permissionMode = normalized;
      }
      const provider = typeof body.provider === "string" ? body.provider.trim() : "";
      const moderatorProvider = typeof body.moderatorProvider === "string" ? body.moderatorProvider.trim() : "";
      const model = typeof body.model === "string" ? body.model.trim() : "";
      const effort = typeof body.effort === "string" ? body.effort.trim() : "";
      const mode = typeof body.mode === "string" ? body.mode.trim() : "";
      const initialPrompt =
        typeof body.initialPrompt === "string"
          ? body.initialPrompt
          : typeof body.prompt === "string"
            ? body.prompt
            : "";
      const initialAttachments = Array.isArray(body.initialAttachments)
        ? body.initialAttachments
        : Array.isArray(body.attachments)
          ? body.attachments
          : [];
      const composerContexts = Array.isArray(body.composerContexts) ? body.composerContexts : [];
      const delivery = typeof body.delivery === "string" ? body.delivery.trim().toLowerCase() : "";
      if (delivery && delivery !== "queue" && delivery !== "steer") {
        return sendJson(res, 400, { ok: false, error: `delivery 仅支持 queue | steer，收到: ${delivery}` });
      }
      const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";

      let chat;
      try {
        chat = collabChats.createChat({
          title: body.title || "",
          workspaceId: body.workspaceId || "",
          defaultCwd: body.defaultCwd || "",
          previewDomain: body.previewDomain || "",
          initialRoles: Array.isArray(body.initialRoles) ? body.initialRoles : [],
          linkedSession: body.linkedSession || null,
          initialPrompt,
          initialAttachments,
          initialChatRefs,
          ...(composerContexts.length > 0 ? { composerContexts } : {}),
          ...(delivery ? { delivery } : {}),
          ...(requestId ? { requestId } : {}),
          moderatorModel: body.moderatorModel || "",
          moderatorEffort: body.moderatorEffort || "",
          moderatorMode: body.moderatorMode || mode,
          moderatorProvider,
          model,
          effort,
          permissionMode,
          provider,
          scaling: body.scaling || null,
        });
      } catch (err) {
        if (err?.code === "REQUEST_ID_CONFLICT") {
          return sendJson(res, 409, { ok: false, code: "REQUEST_ID_CONFLICT", error: err.message });
        }
        throw err;
      }

      // Ensure permissionMode / provider persist even if collabChats.createChat hasn't handled them yet
      if (chat?.id && (permissionMode || provider)) {
        const rawChat = collabChats.getRawChat?.(chat.id);
        let mutated = false;
        if (rawChat) {
          if (permissionMode && rawChat.permissionMode !== permissionMode) {
            rawChat.permissionMode = permissionMode;
            mutated = true;
          }
          if (provider && rawChat.provider !== provider) {
            rawChat.provider = provider;
            mutated = true;
          }
          if (mutated) {
            if (typeof collabChats.persistChatById === "function") {
              collabChats.persistChatById(chat.id);
            }
            chat = collabChats.getChat(chat.id) || chat;
          }
        }
      }

      return sendJson(res, 201, { ok: true, chat });
    }

    if (method === "POST" && pathname === "/api/chats/attach-mr") {
      const body = await readJsonBody(req);
      const resAttach = await collabChats.attachOrCreateMrChat(body);
      return sendJson(res, resAttach.existed ? 200 : 201, { ok: true, ...resAttach });
    }

    const chatMemberMrMatch = pathname.match(/^\/api\/chats\/([^/]+)\/members\/([^/]+)\/mr\/([^/]+)$/);
    if (method === "POST" && chatMemberMrMatch) {
      const chatId = decodeURIComponent(chatMemberMrMatch[1]);
      const memberId = decodeURIComponent(chatMemberMrMatch[2]);
      const rawAction = decodeURIComponent(chatMemberMrMatch[3]).replace(/-/g, "_");
      const body = await readJsonBody(req);
      const result = await collabChats.mrControl(chatId, memberId, {
        action: rawAction,
        text: body.text || "",
        preferredReviewer: body.preferredReviewer || body.reviewer || "",
        reason: body.reason || "",
        mentionReviewer: body.mentionReviewer ?? true,
        mentionTarget: body.mentionTarget ?? null,
        mentions: Array.isArray(body.mentions) ? body.mentions : undefined,
        silent: Boolean(body.silent),
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    const chatMemberQueueActionMatch = pathname.match(/^\/api\/chats\/([^/]+)\/members\/([^/]+)\/queue-action$/);
    if (method === "POST" && chatMemberQueueActionMatch) {
      const chatId = decodeURIComponent(chatMemberQueueActionMatch[1]);
      const memberId = decodeURIComponent(chatMemberQueueActionMatch[2]);
      const body = await readJsonBody(req);
      const action = typeof body?.action === "string" ? body.action.trim() : "";
      const jobId = typeof body?.jobId === "string" ? body.jobId.trim() : "";
      const index = body?.index;

      if (action === "remove") {
        const result = collabChats.removeQueuedJob(chatId, memberId, { jobId, index });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "promote") {
        const result = collabChats.promoteQueuedJob(chatId, memberId, { jobId, index });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "run_now") {
        const result = await collabChats.runQueuedJobNow(chatId, memberId, { jobId, index });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "clear") {
        const result = collabChats.clearMemberQueue(chatId, memberId);
        return sendJson(res, 200, { ok: true, ...result });
      }
      return sendJson(res, 400, {
        ok: false,
        error: action
          ? `不支持的队列操作 action: ${action}（仅支持 remove / promote / run_now / clear）`
          : "缺少队列操作 action（支持 remove / promote / run_now / clear）",
      });
    }

    const chatMemberActionMatch = pathname.match(/^\/api\/chats\/([^/]+)\/members\/([^/]+)\/(abort|reset|clear-queue)$/);
    if (method === "POST" && chatMemberActionMatch) {
      const chatId = decodeURIComponent(chatMemberActionMatch[1]);
      const memberId = decodeURIComponent(chatMemberActionMatch[2]);
      const action = chatMemberActionMatch[3];
      const body = await readJsonBody(req);
      if (action === "abort") {
        const result = await collabChats.abortMemberTurn(
          chatId,
          memberId,
          body.reason || "已手动打断本轮执行",
          { clearQueue: Boolean(body.clearQueue) },
        );
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "clear-queue") {
        const result = collabChats.clearMemberQueue(chatId, memberId);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "reset") {
        const chat = await collabChats.resetMemberContext(chatId, memberId);
        return sendJson(res, 200, { ok: true, chat });
      }
    }

    const chatMembersCleanupMatch = pathname.match(/^\/api\/chats\/([^/]+)\/members\/cleanup-idle$/);
    if (method === "POST" && chatMembersCleanupMatch) {
      const chatId = decodeURIComponent(chatMembersCleanupMatch[1]);
      const result = await collabChats.cleanupIdleDynamicMembers(chatId);
      return sendJson(res, 200, { ok: true, ...result });
    }

    const chatMemberSingleMatch = pathname.match(/^\/api\/chats\/([^/]+)\/members\/([^/]+)$/);
    if (chatMemberSingleMatch) {
      const chatId = decodeURIComponent(chatMemberSingleMatch[1]);
      const memberId = decodeURIComponent(chatMemberSingleMatch[2]);
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const result = collabChats.updateMember(chatId, memberId, body);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "DELETE") {
        const removed = await collabChats.removeMember(chatId, memberId);
        return sendJson(res, 200, { ok: true, removed, chat: collabChats.getChat(chatId) });
      }
    }

    const chatMembersMatch = pathname.match(/^\/api\/chats\/([^/]+)\/members$/);
    if (method === "POST" && chatMembersMatch) {
      const chatId = decodeURIComponent(chatMembersMatch[1]);
      const body = await readJsonBody(req);
      const result = await collabChats.inviteMember(chatId, body, {
        invitedBy: "我",
        allocatedBy: "owner",
        bypassCap: true,
      });
      return sendJson(res, result.existed ? 200 : 201, { ok: true, ...result });
    }

    const chatRecoveryMatch = pathname.match(/^\/api\/chats\/([^/]+)\/recovery\/(resume|discard)$/);
    if (method === "POST" && chatRecoveryMatch) {
      const chatId = decodeURIComponent(chatRecoveryMatch[1]);
      const action = chatRecoveryMatch[2];
      const body = await readJsonBody(req);
      if (action === "resume") {
        const result = await collabChats.resumeChatRecovery(chatId, {
          manual: true,
          memberIds: Array.isArray(body.memberIds) ? body.memberIds : null,
        });
        if (!result.ok) {
          return sendJson(res, 400, { ok: false, error: result.error || "当前对话没有可恢复的中断断点" });
        }
        return sendJson(res, 200, {
          ok: true,
          resumedCount: result.resumedCount,
          chat: result.chat,
        });
      }
      if (action === "discard") {
        const result = await collabChats.discardChatRecovery(chatId, {
          reason: body.reason || "",
        });
        return sendJson(res, 200, {
          ok: true,
          discarded: Boolean(result.discarded),
          chat: result.chat,
        });
      }
    }

    const chatQuestionItemActionMatch = pathname.match(
      /^\/api\/chats\/([^/]+)\/questions\/([^/]+)\/(answer|dismiss)$/,
    );
    if (method === "POST" && chatQuestionItemActionMatch) {
      const chatId = decodeURIComponent(chatQuestionItemActionMatch[1]);
      const questionId = decodeURIComponent(chatQuestionItemActionMatch[2]);
      const action = chatQuestionItemActionMatch[3];
      const body = await readJsonBody(req);

      if (action === "answer") {
        const result = await collabChats.answerUserQuestion(chatId, questionId, body, {
          async: Boolean(body.async),
          interrupt: Boolean(body.interrupt),
          clearQueue: Boolean(body.clearQueue),
        });
        return sendJson(res, 200, {
          ok: true,
          queued: Boolean(result.queued),
          question: result.question,
          response: result.response,
          ownerEntry: result.ownerEntry,
          routedTarget: result.routedTarget,
          chat: result.chat,
        });
      }

      if (action === "dismiss") {
        const result = collabChats.dismissUserQuestion(chatId, questionId, {
          reason: body.reason || "",
        });
        return sendJson(res, 200, { ok: true, ...result });
      }
    }

    const chatQuestionsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/questions$/);
    if (method === "POST" && chatQuestionsMatch) {
      const chatId = decodeURIComponent(chatQuestionsMatch[1]);
      const body = await readJsonBody(req);
      const result = collabChats.createUserQuestion(chatId, body, {
        memberId: body.memberId || "",
        memberLabel: body.memberLabel || "",
        memberRole: body.memberRole || "",
        source: body.source || "api",
      });
      return sendJson(res, 201, { ok: true, ...result });
    }

    const chatMessageRetryMatch = pathname.match(/^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/retry$/);
    if (method === "POST" && chatMessageRetryMatch) {
      const chatId = decodeURIComponent(chatMessageRetryMatch[1]);
      const msgId = decodeURIComponent(chatMessageRetryMatch[2]);
      const result = await collabChats.retryFailedMessage(chatId, msgId);
      const { _turnPromise, ...payload } = result;
      return sendJson(res, 200, { ok: true, ...payload });
    }

    const chatActionMatch = pathname.match(/^\/api\/chats\/([^/]+)\/(messages|read|send-external)$/);
    if (method === "POST" && chatActionMatch) {
      const chatId = decodeURIComponent(chatActionMatch[1]);
      const action = chatActionMatch[2];
      const body = await readJsonBody(req);

      if (action === "read") {
        const chat = collabChats.markChatRead(chatId);
        if (!chat) return sendJson(res, 404, { ok: false, error: `Chat not found: ${chatId}` });
        return sendJson(res, 200, { ok: true, chat });
      }

      if (action === "send-external") {
        const result = await collabChats.sendResultToExternalSession(chatId, {
          text: body.text || "",
          sessionId: body.sessionId || "",
          refMsgId: body.refMsgId !== undefined ? body.refMsgId : null,
          mentions: Array.isArray(body.mentions) ? body.mentions : [],
          mentionSender: Boolean(body.mentionSender),
          authorLabel: "我",
          ...(body.channel ? { channel: String(body.channel).trim() } : {}),
          ...(body.bindingId ? { bindingId: String(body.bindingId).trim() } : {}),
          ...(body.questionId ? { questionId: String(body.questionId).trim() } : {}),
          ...(body.sourceMessageId ? { sourceMessageId: String(body.sourceMessageId).trim() } : {}),
          ...(body.channelMeta && typeof body.channelMeta === "object" ? { channelMeta: body.channelMeta } : {}),
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (action === "messages") {
        const text = String(body.text || "").trim();
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        const chatRefs = Array.isArray(body.chatRefs) ? body.chatRefs : [];
        const composerContexts = Array.isArray(body.composerContexts) ? body.composerContexts : [];
        const delivery = typeof body.delivery === "string" ? body.delivery.trim().toLowerCase() : "";
        if (delivery && delivery !== "queue" && delivery !== "steer") {
          return sendJson(res, 400, { ok: false, error: `delivery 仅支持 queue | steer，收到: ${delivery}` });
        }
        const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
        if (!text && attachments.length === 0 && chatRefs.length === 0 && composerContexts.length === 0) {
          return sendJson(res, 400, { ok: false, error: "消息内容或附件不能同时为空" });
        }
        const msgOpts = {
          interrupt: Boolean(body.interrupt || delivery === "steer"),
          clearQueue: Boolean(body.clearQueue),
          mentions: Array.isArray(body.mentions) ? body.mentions : [],
          replyTo: body.replyTo && typeof body.replyTo === "object" ? body.replyTo : null,
          attachments,
          chatRefs,
          ...(composerContexts.length > 0 ? { composerContexts } : {}),
          ...(delivery ? { delivery } : {}),
          ...(requestId ? { requestId } : {}),
          mode: body.mode || "",
        };
        const isAuthenticatedRemoteChat = Boolean(
          req._remoteAuth &&
            req._remoteAuth.authenticated &&
            (!req._remoteAuth.isLoopback ||
              req._remoteAuth.method === "cookie" ||
              req._remoteAuth.method === "bearer"),
        );
        let remoteChatLeaseId = "";
        if (isAuthenticatedRemoteChat) {
          const luCfg = lockedUseManager.getConfig();
          const ds = browserStreamWsServer?.getNativeDisplayState?.();
          if (
            luCfg.enabled &&
            luCfg.autoUnlockForRemoteChat &&
            ds?.screenLocked === true &&
            !lockedUseManager.isInHumanTakeoverCooldown?.() &&
            !browserStreamWsServer?.isAutoUnlockSuppressed?.()
          ) {
            const acq = await lockedUseManager
              .acquireLease({
                source: "remote_chat",
                reason: `远程对话: ${chatId}`,
              })
              .catch(() => ({ ok: false }));
            if (acq?.ok && acq.leased !== false && acq.leaseId) {
              remoteChatLeaseId = acq.leaseId;
            }
          }
        }
        if (body.async) {
          collabChats
            .sendOwnerMessage(chatId, text, msgOpts)
            .catch((err) => {
              logger.error(`[admin] collab chat turn failed (${chatId}): ${err.message}`);
            })
            .finally(() => {
              if (remoteChatLeaseId) {
                lockedUseManager
                  .releaseLease(remoteChatLeaseId, { reason: "remote_chat_finished" })
                  .catch(() => {});
              }
            });
          return sendJson(res, 202, { ok: true, queued: true, chat: collabChats.getChat(chatId) });
        }
        let result;
        try {
          result = await collabChats.sendOwnerMessage(chatId, text, msgOpts);
        } catch (err) {
          if (err?.code === "REQUEST_ID_CONFLICT") {
            return sendJson(res, 409, { ok: false, code: "REQUEST_ID_CONFLICT", error: err.message });
          }
          throw err;
        } finally {
          if (remoteChatLeaseId) {
            await lockedUseManager
              .releaseLease(remoteChatLeaseId, { reason: "remote_chat_finished" })
              .catch(() => {});
          }
        }
        return sendJson(res, 200, { ok: true, ...result });
      }
    }

    const requireChat = (chatId) => {
      const chat = collabChats.getRawChat(chatId);
      if (!chat) {
        const err = new Error(`Chat not found: ${chatId}`);
        err.statusCode = 404;
        throw err;
      }
      return chat;
    };

    const resolveAllowedChatCwd = (chat, requestedCwd = "") => {
      const fallbackCwd = collabChats.getEffectiveCwd(chat);
      const rawCwd = String(requestedCwd || "").trim();
      if (rawCwd) {
        return resourceManager.assertPathInWorkspace(chat, rawCwd, fallbackCwd);
      }
      const workspaces = resourceManager.getChatWorkspaces(chat, fallbackCwd);
      if (workspaces.length > 0 && workspaces[0]?.path) {
        return resourceManager.assertPathInWorkspace(chat, workspaces[0].path, fallbackCwd);
      }
      if (fallbackCwd) {
        return resourceManager.assertPathInWorkspace(chat, fallbackCwd, fallbackCwd);
      }
      const err = new Error("当前对话没有可用的允许工作目录");
      err.statusCode = 400;
      throw err;
    };

    const assertGitFilePathInWorkspace = (chat, allowedCwd, rawFilePath) => {
      const cleanPath = String(rawFilePath ?? "").trim();
      if (!cleanPath || cleanPath.includes("\0")) {
        const err = new Error("缺少有效的 filePath 参数");
        err.statusCode = 400;
        throw err;
      }
      const candidateAbs = path.isAbsolute(cleanPath) ? cleanPath : path.resolve(allowedCwd, cleanPath);
      resourceManager.assertPathInWorkspace(chat, candidateAbs, collabChats.getEffectiveCwd(chat));
      return cleanPath;
    };

    // Per-Chat Interactive PTY Terminal endpoints
    const chatTermActionMatch = pathname.match(/^\/api\/chats\/([^/]+)\/terminals\/([^/]+)\/(buffer|input|resize)$/);
    if (chatTermActionMatch) {
      const chatId = decodeURIComponent(chatTermActionMatch[1]);
      const termId = decodeURIComponent(chatTermActionMatch[2]);
      const action = chatTermActionMatch[3];
      requireChat(chatId);

      if (method === "GET" && action === "buffer") {
        const buf = terminalManager.getBuffer(chatId, termId);
        return sendJson(res, 200, { ok: true, ...buf });
      }
      if (method === "POST" && action === "input") {
        const body = await readJsonBody(req);
        const data = body?.data !== undefined ? body.data : body?.input;
        if (data === undefined || data === null) {
          return sendJson(res, 400, { ok: false, error: "缺少 data 输入内容" });
        }
        const result = terminalManager.writeInput(chatId, termId, String(data));
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "POST" && action === "resize") {
        const body = await readJsonBody(req);
        const cols = Number(body?.cols);
        const rows = Number(body?.rows);
        if (!Number.isFinite(cols) || !Number.isFinite(rows)) {
          return sendJson(res, 400, { ok: false, error: "cols 和 rows 必须为有效数字" });
        }
        const result = terminalManager.resize(chatId, termId, cols, rows);
        return sendJson(res, 200, { ok: true, ...result });
      }
    }

    const chatTermSingleMatch = pathname.match(/^\/api\/chats\/([^/]+)\/terminals\/([^/]+)$/);
    if (method === "DELETE" && chatTermSingleMatch) {
      const chatId = decodeURIComponent(chatTermSingleMatch[1]);
      const termId = decodeURIComponent(chatTermSingleMatch[2]);
      requireChat(chatId);
      const result = terminalManager.closeTerminal(chatId, termId);
      return sendJson(res, 200, { ok: true, ...result });
    }

    const chatTermsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/terminals$/);
    if (chatTermsMatch) {
      const chatId = decodeURIComponent(chatTermsMatch[1]);
      const chat = requireChat(chatId);
      if (method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          terminals: terminalManager.listTerminals(chatId),
        });
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const allowedCwd = resolveAllowedChatCwd(chat, body?.cwd || "");
        const terminal = terminalManager.createTerminal({
          chatId,
          cwd: allowedCwd,
          cols: body?.cols,
          rows: body?.rows,
          title: body?.title,
          shell: body?.shell,
          env: body?.env,
          cmd: body?.cmd,
        });
        return sendJson(res, 201, { ok: true, terminal });
      }
    }

    // Per-Chat Git Operations endpoints (strictly workspace-guarded)
    const chatGitOpMatch = pathname.match(/^\/api\/chats\/([^/]+)\/git\/(stage|unstage|discard|commit|branches|checkout)$/);
    if (chatGitOpMatch) {
      const chatId = decodeURIComponent(chatGitOpMatch[1]);
      const op = chatGitOpMatch[2];
      const chat = requireChat(chatId);

      if (method === "GET" && op === "branches") {
        const allowedCwd = resolveAllowedChatCwd(chat, urlObj.searchParams.get("cwd") || "");
        const result = await gitListBranches(allowedCwd);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "POST" && (op === "stage" || op === "unstage" || op === "discard")) {
        const body = await readJsonBody(req);
        const allowedCwd = resolveAllowedChatCwd(chat, body?.cwd || "");
        const filePath = assertGitFilePathInWorkspace(chat, allowedCwd, body?.filePath ?? body?.path ?? "");
        const fn = op === "stage" ? gitStageFile : op === "unstage" ? gitUnstageFile : gitDiscardFile;
        const result = await fn(allowedCwd, filePath);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "POST" && op === "commit") {
        const body = await readJsonBody(req);
        const allowedCwd = resolveAllowedChatCwd(chat, body?.cwd || "");
        const result = await gitCommitChanges(allowedCwd, {
          message: body?.message,
          stageAll: Boolean(body?.stageAll),
        });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "POST" && op === "checkout") {
        const body = await readJsonBody(req);
        const allowedCwd = resolveAllowedChatCwd(chat, body?.cwd || "");
        const result = await gitCheckoutBranch(allowedCwd, {
          branch: body?.branch,
          create: Boolean(body?.create),
        });
        return sendJson(res, 200, { ok: true, ...result });
      }
    }

    // Per-Chat Permissions & Approval Dock endpoints
    const chatPermDecideMatch = pathname.match(/^\/api\/chats\/([^/]+)\/permissions\/([^/]+)\/decide$/);
    if (method === "POST" && chatPermDecideMatch) {
      const chatId = decodeURIComponent(chatPermDecideMatch[1]);
      const reqId = decodeURIComponent(chatPermDecideMatch[2]);
      requireChat(chatId);
      const body = await readJsonBody(req);
      const decision = String(body?.decision || "").trim().toLowerCase();
      if (!["allow_once", "allow_session", "deny"].includes(decision)) {
        return sendJson(res, 400, {
          ok: false,
          error: "decision 必须为 allow_once | allow_session | deny",
        });
      }
      const result = permissionGuard.decideApproval(chatId, reqId, {
        decision,
        rememberRule: body?.rememberRule ?? null,
        decidedBy: String(body?.decidedBy || "user"),
      });
      emitInboxNow();
      scheduleStatusBroadcast();
      return sendJson(res, 200, {
        ok: true,
        result,
        pending: permissionGuard.listPending(chatId),
      });
    }

    const chatPermsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/permissions$/);
    if (method === "GET" && chatPermsMatch) {
      const chatId = decodeURIComponent(chatPermsMatch[1]);
      const chat = requireChat(chatId);
      const permState =
        typeof collabChats.getPermissionState === "function"
          ? collabChats.getPermissionState(chatId)
          : null;
      const mode = permState?.mode || normalizePermissionMode(chat.permissionMode, "full_auto");
      const pending = Array.isArray(permState?.pending) ? permState.pending : permissionGuard.listPending(chatId);
      const sessionRules = permState
        ? {
            allowRules: Array.isArray(permState.sessionAllowRules) ? permState.sessionAllowRules : [],
            denyRules: Array.isArray(permState.sessionDenyRules) ? permState.sessionDenyRules : [],
          }
        : permissionGuard.getSessionRules(chatId);
      return sendJson(res, 200, {
        ok: true,
        chatId,
        mode,
        permissionMode: mode,
        pending,
        sessionAllowRules: sessionRules.allowRules || [],
        sessionDenyRules: sessionRules.denyRules || [],
        sessionRules,
        globalRules: permissionGuard.getGlobalRules(),
        auditLog: permissionGuard.getAuditLog(chatId).slice(-100),
      });
    }

    const chatPermModeMatch = pathname.match(/^\/api\/chats\/([^/]+)\/permission-mode$/);
    if ((method === "PUT" || method === "PATCH") && chatPermModeMatch) {
      const chatId = decodeURIComponent(chatPermModeMatch[1]);
      const chat = requireChat(chatId);
      const body = await readJsonBody(req);
      const rawMode = String(body?.permissionMode ?? body?.mode ?? "").trim();
      const normalizedMode = normalizePermissionMode(rawMode, "");
      if (!rawMode || !normalizedMode || !PERMISSION_MODES.includes(normalizedMode)) {
        return sendJson(res, 400, {
          ok: false,
          error: "permissionMode 必须为 readonly | safe_auto | full_auto",
        });
      }
      let updatedChat = null;
      if (typeof collabChats.setChatPermissionMode === "function") {
        const r = await collabChats.setChatPermissionMode(chatId, normalizedMode);
        updatedChat = r?.chat || r || collabChats.getChat(chatId);
      } else if (typeof collabChats.setPermissionMode === "function") {
        const r = await collabChats.setPermissionMode(chatId, normalizedMode);
        updatedChat = r?.chat || r || collabChats.getChat(chatId);
      } else {
        chat.permissionMode = normalizedMode;
        chat.updatedAt = Date.now();
        if (typeof collabChats.persistChatById === "function") {
          collabChats.persistChatById(chatId);
        }
        chatsRev++;
        updatedChat = collabChats.getChat(chatId);
        if (updatedChat) {
          sseDeltaBus.emitChatMetaDelta({
            chatId,
            patch: { permissionMode: normalizedMode },
            updatedAt: updatedChat.updatedAt,
          });
          broadcastChatUpdated(updatedChat, { legacyOnly: true });
        }
      }
      return sendJson(res, 200, {
        ok: true,
        chatId,
        permissionMode: normalizedMode,
        chat: updatedChat,
      });
    }

    // Per-Chat Checkpoints, Rewind, Fork, Compact & Postmortem Export endpoints
    const chatCheckpointsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/checkpoints$/);
    if (method === "GET" && chatCheckpointsMatch) {
      const chatId = decodeURIComponent(chatCheckpointsMatch[1]);
      requireChat(chatId);
      const checkpoints = checkpointManager.listCheckpoints(chatId);
      return sendJson(res, 200, { ok: true, chatId, checkpoints });
    }

    const chatCpRewindMatch = pathname.match(/^\/api\/chats\/([^/]+)\/checkpoints\/([^/]+)\/rewind$/);
    const chatRewindMatch = pathname.match(/^\/api\/chats\/([^/]+)\/rewind$/);
    if (method === "POST" && (chatCpRewindMatch || chatRewindMatch)) {
      const chatId = decodeURIComponent((chatCpRewindMatch || chatRewindMatch)[1]);
      const chat = requireChat(chatId);
      const body = await readJsonBody(req);
      const pathCheckpointId = chatCpRewindMatch ? decodeURIComponent(chatCpRewindMatch[2]).trim() : "";
      const checkpointId = String(pathCheckpointId || body?.checkpointId || "").trim();
      const messageId = String(body?.messageId || "").trim();
      const rawScope = String(body?.scope ?? body?.mode ?? (checkpointId ? "both" : "chat"))
        .trim()
        .toLowerCase();
      const scope = rawScope === "conversation" ? "chat" : rawScope;
      if (!["code", "chat", "both"].includes(scope)) {
        return sendJson(res, 400, { ok: false, error: "scope 必须为 code | chat | both" });
      }
      if (!checkpointId && !messageId) {
        return sendJson(res, 400, { ok: false, error: "缺少 checkpointId 或 messageId 参数" });
      }

      if (checkpointId && (scope === "code" || scope === "both")) {
        const cp = checkpointManager.getCheckpoint(chatId, checkpointId);
        if (!cp) {
          return sendJson(res, 404, { ok: false, error: `Checkpoint not found: ${checkpointId}` });
        }
        if (cp.repoRoot) {
          resourceManager.assertPathInWorkspace(chat, cp.repoRoot, collabChats.getEffectiveCwd(chat));
        }
      }

      if (typeof collabChats.rewindChat === "function") {
        const result = await collabChats.rewindChat(chatId, { checkpointId, messageId, scope });
        const backupCheckpoint = result?.backupCheckpoint || null;
        return sendJson(res, 200, {
          ok: true,
          ...result,
          scope: result?.scope || scope,
          backupCheckpoint,
          backupCheckpointId: result?.backupCheckpointId || backupCheckpoint?.id || "",
        });
      }

      let codeResult = null;
      let targetMessageId = messageId;
      if (checkpointId) {
        const cp = checkpointManager.getCheckpoint(chatId, checkpointId);
        if (!cp) {
          return sendJson(res, 404, { ok: false, error: `Checkpoint not found: ${checkpointId}` });
        }
        if (!targetMessageId && cp.messageId) targetMessageId = cp.messageId;
        if (scope === "code" || scope === "both") {
          await asyncCheckpointScheduler.waitPending(chatId, "", 5000);
          codeResult = await checkpointManager.rewindCode(chatId, checkpointId);
        }
      }
      let truncatedCount = 0;
      if ((scope === "chat" || scope === "both") && targetMessageId && Array.isArray(chat.timeline)) {
        const idx = chat.timeline.findIndex((m) => m && m.id === targetMessageId);
        if (idx >= 0) {
          truncatedCount = chat.timeline.length - (idx + 1);
          chat.timeline = chat.timeline.slice(0, idx + 1);
          chat.updatedAt = Date.now();
          if (typeof collabChats.persistChatById === "function") {
            collabChats.persistChatById(chatId);
          }
          chatsRev++;
          const formatted = collabChats.getChat(chatId);
          if (formatted) broadcastChatUpdated(formatted, { timelineChanged: true });
        } else if (scope === "chat") {
          return sendJson(res, 404, { ok: false, error: `Message not found: ${targetMessageId}` });
        }
      }
      const backupCheckpoint = codeResult?.backupCheckpoint || null;
      return sendJson(res, 200, {
        ok: true,
        chatId,
        scope,
        codeRewind: codeResult,
        backupCheckpoint,
        backupCheckpointId: backupCheckpoint?.id || "",
        truncatedCount,
        chat: collabChats.getChat(chatId),
      });
    }

    const chatForkMatch = pathname.match(/^\/api\/chats\/([^/]+)\/fork$/);
    if (method === "POST" && chatForkMatch) {
      const chatId = decodeURIComponent(chatForkMatch[1]);
      const rawChat = requireChat(chatId);
      const body = await readJsonBody(req);
      const messageId = String(body?.messageId || body?.upToMessageId || "").trim();
      const title = String(body?.title || body?.newTitle || "").trim();

      if (typeof collabChats.forkChat === "function") {
        const result = await collabChats.forkChat(chatId, { messageId, title });
        const payload = result && typeof result === "object" && result.chat ? result : { chat: result };
        return sendJson(res, 201, { ok: true, ...payload });
      }

      const forkData = checkpointManager.buildForkChatData(rawChat, {
        messageId,
        title,
      });
      const created = collabChats.createChat({
        title: forkData.title,
        workspaceId: forkData.workspaceId || "",
        defaultCwd: forkData.defaultCwd || "",
      });
      const newRaw = collabChats.getRawChat?.(created.id);
      if (newRaw) {
        newRaw.timeline = Array.isArray(forkData.timeline) ? forkData.timeline : [];
        newRaw.resources = Array.isArray(forkData.resources) ? forkData.resources : [];
        newRaw.forkedFrom = forkData.forkedFrom || { chatId, messageId };
        if (forkData.permissionMode) newRaw.permissionMode = forkData.permissionMode;
        if (typeof collabChats.persistChatById === "function") {
          collabChats.persistChatById(created.id);
        }
        chatsRev++;
      }
      const finalChat = collabChats.getChat(created.id) || created;
      broadcastChatCreated(finalChat);
      return sendJson(res, 201, {
        ok: true,
        chat: finalChat,
        sourceChatId: chatId,
        forkedFrom: forkData.forkedFrom || { chatId, messageId },
      });
    }

    const chatCompactMatch = pathname.match(/^\/api\/chats\/([^/]+)\/compact$/);
    if (method === "POST" && chatCompactMatch) {
      const chatId = decodeURIComponent(chatCompactMatch[1]);
      const rawChat = requireChat(chatId);
      const body = await readJsonBody(req);
      const memberId = String(body?.memberId || "").trim();
      const reason = String(body?.reason || "").trim();

      if (typeof collabChats.compactMemberContext === "function") {
        const result = await collabChats.compactMemberContext(chatId, {
          memberId,
          ...(reason ? { reason } : {}),
          mode: "manual",
        });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (typeof collabChats.compactChat === "function") {
        const result = await collabChats.compactChat(chatId, {
          memberId,
          async: Boolean(body?.async),
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      const targetMember =
        (memberId && (rawChat.members || []).find((m) => m.id === memberId)) ||
        (rawChat.members || []).find((m) => m.role === "moderator") ||
        (rawChat.members || [])[0] ||
        null;
      const compact = checkpointManager.buildCompactPrompt(rawChat, targetMember);
      const safeCompact =
        compact && typeof compact === "object"
          ? { prompt: String(compact.prompt || ""), summary: String(compact.summary || "") }
          : { prompt: String(compact || ""), summary: "" };
      return sendJson(res, 200, {
        ok: true,
        chatId,
        memberId: targetMember?.id || "",
        ...safeCompact,
        chat: collabChats.getChat(chatId),
      });
    }

    const chatExportMatch = pathname.match(/^\/api\/chats\/([^/]+)\/export$/);
    if (method === "GET" && chatExportMatch) {
      const chatId = decodeURIComponent(chatExportMatch[1]);
      const rawChat = requireChat(chatId);
      const rawFormat = String(urlObj.searchParams.get("format") || "md").trim().toLowerCase();
      if (!["md", "markdown", "html"].includes(rawFormat)) {
        return sendJson(res, 400, { ok: false, error: "format 仅支持 md 或 html" });
      }
      const isHtml = rawFormat === "html";
      const includeTools =
        urlObj.searchParams.get("includeTools") === "1" ||
        urlObj.searchParams.get("includeTools") === "true";
      const includeThinking =
        urlObj.searchParams.get("includeThinking") === "1" ||
        urlObj.searchParams.get("includeThinking") === "true";
      const isDownload =
        urlObj.searchParams.get("download") === "1" || urlObj.searchParams.get("download") === "true";

      const formattedChat = collabChats.getChat(chatId) || rawChat;
      const wsInfo = formattedChat.workspaceId ? workspaceStore.get(formattedChat.workspaceId) : null;
      let gitDiff = formattedChat.gitDiff || null;
      if (!gitDiff && urlObj.searchParams.get("includeDiff") !== "0") {
        try {
          const d = await resourceManager.getGitDiff(rawChat, {
            mode: "working",
            fallbackCwd: collabChats.getEffectiveCwd(rawChat),
          });
          if (d && d.isGitRepo && Array.isArray(d.files) && d.files.length > 0) {
            gitDiff = d;
          }
        } catch {
          // Non-git or unavailable cwd is non-fatal for export
        }
      }

      const exportPayload = {
        ...formattedChat,
        ...(wsInfo?.name ? { workspaceName: wsInfo.name } : {}),
        ...(gitDiff ? { gitDiff } : {}),
      };
      const rendered = isHtml
        ? exportChatToHtml(exportPayload, { includeTools, includeThinking })
        : exportChatToMarkdown(exportPayload, { includeTools, includeThinking });

      const ext = isHtml ? "html" : "md";
      const safeAscii = String(formattedChat.id || "chat").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "chat";
      const safeUtf8Title =
        String(formattedChat.title || safeAscii)
          .replace(/[\r\n\0/\\:*?"<>|]+/g, "_")
          .trim()
          .slice(0, 80) || safeAscii;
      const disposition = `${isDownload ? "attachment" : "inline"}; filename="${safeAscii}.${ext}"; filename*=UTF-8''${encodeURIComponent(`${safeUtf8Title}.${ext}`)}`;
      const bodyBuf = Buffer.from(rendered, "utf8");

      res.writeHead(200, {
        "Content-Type": isHtml ? "text/html; charset=utf-8" : "text/markdown; charset=utf-8",
        "Content-Disposition": disposition,
        "Content-Length": bodyBuf.length,
        "Cache-Control": "no-store",
      });
      res.end(bodyBuf);
      return;
    }

    // Resource static file serving (with Range support for <video> playback)
    const resourceFileMatch = pathname.match(/^\/api\/resource-files\/([^/]+)\/([^/]+)$/);
    if ((method === "GET" || method === "HEAD") && resourceFileMatch) {
      const chatId = decodeURIComponent(resourceFileMatch[1]);
      const fileName = decodeURIComponent(resourceFileMatch[2]);
      if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) {
        return sendJson(res, 400, { ok: false, error: "Invalid resource file name" });
      }
      const resolved = resourceManager.resolveResourceFile(chatId, fileName);
      if (!resolved || !resolved.filePath) {
        return sendJson(res, 404, { ok: false, error: "Resource file not found" });
      }
      await serveFileWithRange(req, res, resolved.filePath, {
        mimeType: resolved.mimeType || guessMimeFromExt(resolved.filePath),
        cacheControl: "public, max-age=86400",
      });
      return;
    }

    // Generic same-origin built-in browser reverse proxy (external sites, arbitrary local ports & *.localhost)
    if (pathname === BROWSER_PROXY_ROOT || pathname.startsWith(BROWSER_PROXY_PREFIX)) {
      await handleBrowserProxy(req, res, urlObj);
      return;
    }

    // Same-origin local preview server reverse proxy + HTML inspector injection
    const previewProxyMatch = pathname.match(/^\/api\/preview-proxy\/([^/]+)(\/.*)?$/);
    if (previewProxyMatch) {
      const serverId = decodeURIComponent(previewProxyMatch[1]);
      const subPath = previewProxyMatch[2] || "";
      const srv = resourceManager.getPreviewServer(serverId);
      if (!srv) {
        return sendJson(res, 404, { ok: false, error: `Preview server not found: ${serverId}` });
      }
      if (srv.status !== "running" && srv.status !== "starting") {
        return sendJson(res, 503, { ok: false, error: `Preview server is not active (status=${srv.status})` });
      }

      if (subPath === "" && (method === "GET" || method === "HEAD")) {
        res.writeHead(302, {
          Location: `/api/preview-proxy/${encodeURIComponent(serverId)}/${urlObj.search || ""}`,
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      let targetHost = "127.0.0.1";
      let targetPort = Number(srv.port || 0);
      const loopbackCandidate = srv.localUrl || srv.url || "";
      if (loopbackCandidate) {
        try {
          const parsedUrl = new URL(loopbackCandidate);
          if (["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"].includes(parsedUrl.hostname)) {
            targetHost =
              parsedUrl.hostname === "0.0.0.0"
                ? "127.0.0.1"
                : parsedUrl.hostname === "[::1]"
                  ? "::1"
                  : parsedUrl.hostname;
            if (!targetPort) {
              targetPort = parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === "https:" ? 443 : 80;
            }
          }
        } catch {}
      }
      if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
        return sendJson(res, 503, { ok: false, error: "Preview server port unavailable" });
      }

      const proxyPrefix = `/api/preview-proxy/${encodeURIComponent(serverId)}`;
      const hostHeaderTarget = targetHost === "::1" ? `[::1]:${targetPort}` : `${targetHost}:${targetPort}`;
      const publicBaseUrl =
        srv.url && /^https?:\/\//i.test(String(srv.url))
          ? String(srv.url).replace(/\/+$/, "")
          : `http://${hostHeaderTarget}`;
      const targetBaseUrl = publicBaseUrl;
      const upstreamPath = (subPath || "/") + (urlObj.search || "");
      const fwdHeaders = { ...req.headers };
      fwdHeaders.host = hostHeaderTarget;
      fwdHeaders["accept-encoding"] = "identity";
      delete fwdHeaders["x-forwarded-host"];

      await new Promise((resolve) => {
        let finished = false;
        const done = () => {
          if (!finished) {
            finished = true;
            resolve();
          }
        };

        const proxyReq = http.request(
          {
            hostname: targetHost,
            port: targetPort,
            path: upstreamPath,
            method,
            headers: fwdHeaders,
          },
          (proxyRes) => {
            const outHeaders = {};
            for (const [k, v] of Object.entries(proxyRes.headers)) {
              const lk = k.toLowerCase();
              if (lk === "x-frame-options") continue;
              if (lk === "content-security-policy") {
                const cleanedCsp = stripFrameAncestorsFromCsp(v);
                if (cleanedCsp) outHeaders[k] = cleanedCsp;
                continue;
              }
              if (lk === "location" && typeof v === "string") {
                if (v.startsWith("/") && !v.startsWith("/api/preview-proxy/")) {
                  outHeaders[k] = `${proxyPrefix}${v}`;
                } else if (publicBaseUrl && v.startsWith(publicBaseUrl)) {
                  const rest = v.slice(publicBaseUrl.length) || "/";
                  outHeaders[k] = `${proxyPrefix}${rest.startsWith("/") ? rest : `/${rest}`}`;
                } else if (
                  v.startsWith(`http://127.0.0.1:${targetPort}`) ||
                  v.startsWith(`http://localhost:${targetPort}`) ||
                  v.startsWith(`http://[::1]:${targetPort}`)
                ) {
                  outHeaders[k] = v.replace(/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/, proxyPrefix);
                } else {
                  outHeaders[k] = v;
                }
                continue;
              }
              outHeaders[k] = v;
            }

            const statusCode = proxyRes.statusCode || 200;
            const contentType = String(proxyRes.headers["content-type"] || "").toLowerCase();
            const isHtml =
              contentType.includes("text/html") &&
              method !== "HEAD" &&
              statusCode !== 204 &&
              statusCode !== 304;
            const MAX_INJECT_BYTES = 4 * 1024 * 1024;

            if (!isHtml) {
              res.writeHead(statusCode, outHeaders);
              proxyRes.pipe(res);
              proxyRes.on("end", done);
              proxyRes.on("error", done);
              return;
            }

            const chunks = [];
            let bufferedSize = 0;
            let passthrough = false;

            proxyRes.on("data", (chunk) => {
              if (passthrough) {
                res.write(chunk);
                return;
              }
              bufferedSize += chunk.length;
              if (bufferedSize > MAX_INJECT_BYTES) {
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
                res.end();
                done();
                return;
              }
              let buf = Buffer.concat(chunks);
              const enc = String(proxyRes.headers["content-encoding"] || "").toLowerCase().trim();
              if (enc && enc !== "identity") {
                try {
                  if (enc === "gzip") buf = await gunzipAsync(buf);
                  else if (enc === "deflate") buf = await inflateAsync(buf);
                  else if (enc === "br") buf = await brotliDecompressAsync(buf);
                } catch {
                  // Serve uncompressed fallback raw if decompression fails
                  if (!res.writableEnded && !res.destroyed) {
                    res.writeHead(statusCode, outHeaders);
                    res.end(buf);
                  }
                  done();
                  return;
                }
              }
              if (res.writableEnded || res.destroyed) {
                done();
                return;
              }
              const { telemetryTag, scriptTag } = getCachedProxyScripts(proxyPrefix, targetBaseUrl);
              const injected = injectProxyScriptsIntoHtml(buf.toString("utf8"), telemetryTag, scriptTag);
              const finalBuf = Buffer.from(injected, "utf8");
              for (const k of Object.keys(outHeaders)) {
                const lk = k.toLowerCase();
                if (lk === "content-length" || lk === "content-encoding" || lk === "etag" || lk === "transfer-encoding") {
                  delete outHeaders[k];
                }
              }
              outHeaders["content-length"] = String(finalBuf.length);
              res.writeHead(statusCode, outHeaders);
              res.end(finalBuf);
              done();
            });

            proxyRes.on("error", () => {
              try { res.end(); } catch {}
              done();
            });
          },
        );

        proxyReq.on("error", (err) => {
          if (!res.headersSent) {
            sendJson(res, 502, { ok: false, error: `Preview proxy failed: ${err.message}` });
          } else {
            try { res.end(); } catch {}
          }
          done();
        });

        res.on("close", () => {
          if (!res.writableFinished) proxyReq.destroy();
          done();
        });

        if (method === "GET" || method === "HEAD") {
          proxyReq.end();
        } else {
          req.pipe(proxyReq);
        }
      });
      return;
    }

    // Per-Chat Resource Workbench REST endpoints
    const chatWorkspacesMatch = pathname.match(/^\/api\/chats\/([^/]+)\/workspaces$/);
    if (method === "GET" && chatWorkspacesMatch) {
      const chatId = decodeURIComponent(chatWorkspacesMatch[1]);
      const result = collabChats.getChatWorkspaces(chatId);
      return sendJson(res, 200, { ok: true, ...result });
    }

    const chatDiffMatch = pathname.match(/^\/api\/chats\/([^/]+)\/diff$/);
    if (method === "GET" && chatDiffMatch) {
      const chatId = decodeURIComponent(chatDiffMatch[1]);
      const chat = requireChat(chatId);
      const cwd = urlObj.searchParams.get("cwd") || "";
      const mode = urlObj.searchParams.get("mode") === "branch" ? "branch" : "working";
      const boundMr =
        (chat.members || []).find(
          (m) => m.role === "mr_review" && m.mr?.targetBranch && m.status !== "merged" && m.status !== "closed",
        ) || (chat.members || []).find((m) => m.role === "mr_review" && m.mr?.targetBranch);
      const targetBranch = urlObj.searchParams.get("targetBranch") || boundMr?.mr?.targetBranch || "";
      const diff = await resourceManager.getGitDiff(chat, {
        cwd,
        mode,
        targetBranch,
        fallbackCwd: collabChats.getEffectiveCwd(chat),
      });
      return sendJson(res, 200, { ok: true, diff });
    }

    const chatFilesTreeMatch = pathname.match(/^\/api\/chats\/([^/]+)\/files\/tree$/);
    if (method === "GET" && chatFilesTreeMatch) {
      const chatId = decodeURIComponent(chatFilesTreeMatch[1]);
      const chat = requireChat(chatId);
      const cwd = urlObj.searchParams.get("cwd") || "";
      const relPath = urlObj.searchParams.get("path") || "";
      const showHidden =
        urlObj.searchParams.get("showHidden") === "1" || urlObj.searchParams.get("showHidden") === "true";
      const tree = resourceManager.listDirectory(chat, {
        cwd,
        relPath,
        showHidden,
        fallbackCwd: collabChats.getEffectiveCwd(chat),
      });
      return sendJson(res, 200, { ok: true, tree });
    }

    const chatFilesSearchMatch = pathname.match(/^\/api\/chats\/([^/]+)\/files\/search$/);
    if (method === "GET" && chatFilesSearchMatch) {
      const chatId = decodeURIComponent(chatFilesSearchMatch[1]);
      const chat = requireChat(chatId);
      const cwd = urlObj.searchParams.get("cwd") || "";
      const query = urlObj.searchParams.get("q") || "";
      const showHidden =
        urlObj.searchParams.get("showHidden") === "1" || urlObj.searchParams.get("showHidden") === "true";
      const limit = Number(urlObj.searchParams.get("limit") || 60);
      const results =
        typeof resourceManager.searchFilesAsync === "function"
          ? await resourceManager.searchFilesAsync(chat, {
              cwd,
              query,
              limit,
              showHidden,
              fallbackCwd: collabChats.getEffectiveCwd(chat),
            })
          : resourceManager.searchFiles(chat, {
              cwd,
              query,
              limit,
              showHidden,
              fallbackCwd: collabChats.getEffectiveCwd(chat),
            });
      return sendJson(res, 200, { ok: true, results });
    }

    const chatFilesContentMatch = pathname.match(/^\/api\/chats\/([^/]+)\/files\/content$/);
    if (method === "GET" && chatFilesContentMatch) {
      const chatId = decodeURIComponent(chatFilesContentMatch[1]);
      const chat = requireChat(chatId);
      const filePath = String(urlObj.searchParams.get("path") || "").trim();
      if (!filePath) return sendJson(res, 400, { ok: false, error: "缺少 path 参数" });
      const maxBytesParam = urlObj.searchParams.get("maxBytes");
      const showHidden =
        urlObj.searchParams.get("showHidden") === "1" || urlObj.searchParams.get("showHidden") === "true";
      const file = resourceManager.readFilePreview(chat, {
        filePath,
        showHidden,
        ...(maxBytesParam ? { maxBytes: Number(maxBytesParam) } : {}),
        fallbackCwd: collabChats.getEffectiveCwd(chat),
      });
      return sendJson(res, 200, { ok: true, file });
    }

    const chatFilesRawMatch = pathname.match(/^\/api\/chats\/([^/]+)\/files\/raw$/);
    if ((method === "GET" || method === "HEAD") && chatFilesRawMatch) {
      const chatId = decodeURIComponent(chatFilesRawMatch[1]);
      const chat = requireChat(chatId);
      const filePath = String(urlObj.searchParams.get("path") || "").trim();
      if (!filePath) return sendJson(res, 400, { ok: false, error: "缺少 path 参数" });
      let resolvedPath = resourceManager.assertPathAllowed(chat, filePath, collabChats.getEffectiveCwd(chat));
      if (!fs.existsSync(resolvedPath) && typeof resourceManager.resolveArchivedFallbackPath === "function") {
        const archivedFallback = resourceManager.resolveArchivedFallbackPath(chat, resolvedPath);
        if (archivedFallback) resolvedPath = archivedFallback;
      }
      await serveFileWithRange(req, res, resolvedPath, { cacheControl: "private, max-age=60" });
      return;
    }

    const chatFilesOpenMatch = pathname.match(/^\/api\/chats\/([^/]+)\/files\/open$/);
    if (method === "POST" && chatFilesOpenMatch) {
      const chatId = decodeURIComponent(chatFilesOpenMatch[1]);
      const chat = requireChat(chatId);
      const body = await readJsonBody(req);
      const filePath = String(body.path || body.filePath || "").trim();
      if (!filePath) return sendJson(res, 400, { ok: false, error: "缺少 path 参数" });
      await resourceManager.openInOs(chat, {
        filePath,
        reveal: Boolean(body.reveal),
        fallbackCwd: collabChats.getEffectiveCwd(chat),
      });
      return sendJson(res, 200, { ok: true, opened: true });
    }

    const chatResourceRerunMatch = pathname.match(/^\/api\/chats\/([^/]+)\/resources\/([^/]+)\/rerun$/);
    if (method === "POST" && chatResourceRerunMatch) {
      const chatId = decodeURIComponent(chatResourceRerunMatch[1]);
      const rid = decodeURIComponent(chatResourceRerunMatch[2]);
      const result = await collabChats.rerunTestResource(chatId, rid);
      return sendJson(res, 200, { ok: true, ...result });
    }

    const chatResourceQrImageMatch = pathname.match(/^\/api\/chats\/([^/]+)\/resources\/([^/]+)\/qr-image$/);
    if (method === "GET" && chatResourceQrImageMatch) {
      const chatId = decodeURIComponent(chatResourceQrImageMatch[1]);
      const rid = decodeURIComponent(chatResourceQrImageMatch[2]);
      const chat = requireChat(chatId);
      const item = (Array.isArray(chat.resources) ? chat.resources : []).find((r) => r && r.id === rid);
      if (!item) return sendJson(res, 404, { ok: false, error: "资源不存在" });
      let filePath = item.path && fs.existsSync(item.path) ? item.path : "";
      if (!filePath && typeof resourceManager.resolveArchivedFallbackPath === "function") filePath = resourceManager.resolveArchivedFallbackPath(chat, item.meta?.originalPath || item.path);
      if (!filePath && item.meta?.fileName) filePath = resourceManager.resolveResourceFile(chatId, item.meta.fileName)?.filePath || "";
      if (!filePath) return sendJson(res, 404, { ok: false, error: "图片文件不存在" });
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size > MAX_QR_IMAGE_BYTES) return sendJson(res, 413, { ok: false, error: "图片过大或非法" });
      const buf = fs.readFileSync(filePath);
      if (!isPngBuffer(buf)) {
        res.writeHead(200, { "Content-Type": item.mimeType || "application/octet-stream", "Cache-Control": "private, no-cache, no-store, must-revalidate" });
        return res.end(buf);
      }
      const det = inspectImageFileForQr(filePath);
      const out = det.found
        ? cropQrFromPngBuffer(buf, det.box, { quietZoneModules: 4, targetMinSize: 240, inverted: det.inverted, moduleSize: det.moduleSize })
        : det.imageWidth > 0 && det.imageHeight > 0
          ? cropQrFromPngBuffer(buf, { x: 0, y: 0, width: det.imageWidth, height: det.imageHeight }, { quietZoneModules: 4, targetMinSize: 240 })
          : null;
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "private, no-cache, no-store, must-revalidate" });
      return res.end(out || buf);
    }

    const chatResourceSingleMatch = pathname.match(/^\/api\/chats\/([^/]+)\/resources\/([^/]+)$/);
    if (chatResourceSingleMatch) {
      const chatId = decodeURIComponent(chatResourceSingleMatch[1]);
      const rid = decodeURIComponent(chatResourceSingleMatch[2]);
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const result = collabChats.updateResource(chatId, rid, body);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "DELETE") {
        const result = collabChats.removeResource(chatId, rid);
        return sendJson(res, 200, { ok: true, ...result });
      }
    }

    const chatResourcesMatch = pathname.match(/^\/api\/chats\/([^/]+)\/resources$/);
    if (chatResourcesMatch) {
      const chatId = decodeURIComponent(chatResourcesMatch[1]);
      if (method === "GET") {
        const data = collabChats.syncResources(chatId);
        return sendJson(res, 200, {
          ok: true,
          resources: data.resources,
          previewServers: data.previewServers,
          workspaces: data.workspaces,
        });
      }
      if (method === "POST") {
        const body = await readJsonBody(req, 24 * 1024 * 1024);
        const result = collabChats.addResource(chatId, body);
        return sendJson(res, 201, { ok: true, ...result });
      }
    }

    const chatWorktreePrepareMrMatch = pathname.match(/^\/api\/chats\/([^/]+)\/worktree\/prepare-mr$/);
    if (method === "POST" && chatWorktreePrepareMrMatch) {
      const chatId = decodeURIComponent(chatWorktreePrepareMrMatch[1]);
      const body = await readJsonBody(req);
      const result = await collabChats.preparePeerMrWorktree(chatId, {
        memberId: body.memberId || "",
        mrUrl: body.mrUrl || body.url || "",
        repoId: body.repoId || "",
        mrId: body.mrId || "",
        repoName: body.repoName || "",
        sourceBranch: body.sourceBranch || body.branch || "",
        repoPath: body.repoPath || "",
        waitForDeps: body.waitForDeps !== false,
        depsWaitMs: body.depsWaitMs ? Number(body.depsWaitMs) : undefined,
      });
      return sendJson(res, 200, result);
    }

    const chatPreviewStartMatch = pathname.match(/^\/api\/chats\/([^/]+)\/preview-servers\/start$/);
    if (method === "POST" && chatPreviewStartMatch) {
      const chatId = decodeURIComponent(chatPreviewStartMatch[1]);
      const body = await readJsonBody(req);
      const mode =
        body.mode ||
        (body.port !== undefined && body.port !== "" ? "bind-port" : body.command ? "command" : "static");
      const result = await collabChats.startPreviewServer(chatId, {
        cwd: body.cwd || "",
        command: body.command || "",
        mode,
        port: body.port !== undefined && body.port !== "" ? Number(body.port) : undefined,
        domain: body.domain || "",
        label: body.label || "",
        forceUnsafe: Boolean(body.forceUnsafe),
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    const chatPreviewActionMatch = pathname.match(/^\/api\/chats\/([^/]+)\/preview-servers\/([^/]+)\/(stop|restart|logs)$/);
    if (chatPreviewActionMatch) {
      const chatId = decodeURIComponent(chatPreviewActionMatch[1]);
      const sid = decodeURIComponent(chatPreviewActionMatch[2]);
      const action = chatPreviewActionMatch[3];
      if (method === "POST" && action === "stop") {
        const result = await collabChats.stopPreviewServer(chatId, sid);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "POST" && action === "restart") {
        const result = await collabChats.restartPreviewServer(chatId, sid);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "GET" && action === "logs") {
        requireChat(chatId);
        const srv = resourceManager.getPreviewServer(sid);
        const rawLogs = resourceManager.getPreviewServerLogs(chatId, sid);
        if (!rawLogs && !srv) {
          return sendJson(res, 404, { ok: false, error: `Preview server not found: ${sid}` });
        }
        const isObj = rawLogs && typeof rawLogs === "object" && !Array.isArray(rawLogs);
        return sendJson(res, 200, {
          ok: true,
          serverId: (isObj && rawLogs.serverId) || srv?.id || sid,
          status: (isObj && rawLogs.status) || srv?.status || "stopped",
          url: (isObj && rawLogs.url) || srv?.url || "",
          logs: Array.isArray(rawLogs) ? rawLogs : Array.isArray(rawLogs?.logs) ? rawLogs.logs : [],
        });
      }
    }

    const chatPreviewListMatch = pathname.match(/^\/api\/chats\/([^/]+)\/preview-servers$/);
    if (method === "GET" && chatPreviewListMatch) {
      const chatId = decodeURIComponent(chatPreviewListMatch[1]);
      const chat = requireChat(chatId);
      const cwd = urlObj.searchParams.get("cwd") || "";
      const previewCfg = collabChats.getPreviewConfig?.() || extractPreviewConfig(rawConfig);
      const servers = resourceManager.listPreviewServers(chatId);
      const detected = resourceManager.detectPreviewScripts(chat, cwd, {
        fallbackCwd: collabChats.getEffectiveCwd(chat),
        domain: chat.previewDomain || "",
        repoCommands: previewCfg.repoCommands || {},
      });
      return sendJson(res, 200, {
        ok: true,
        servers,
        detected,
        previewDomain: chat.previewDomain || detected?.boundDomain || "",
      });
    }

    const chatBrowserSnapshotMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/snapshot$/);
    if (method === "POST" && chatBrowserSnapshotMatch) {
      const chatId = decodeURIComponent(chatBrowserSnapshotMatch[1]);
      const body = await readJsonBody(req);
      const targetUrl = String(body.url || "").trim();
      if (!targetUrl) return sendJson(res, 400, { ok: false, error: "缺少 url 参数" });
      const result = await collabChats.captureBrowserSnapshot(chatId, {
        url: targetUrl,
        width: body.width ? Number(body.width) : undefined,
        height: body.height ? Number(body.height) : undefined,
        title: String(body.title || ""),
        linkedTestId: String(body.linkedTestId || ""),
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    const chatBrowserTelemetryMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/telemetry$/);
    if (method === "POST" && chatBrowserTelemetryMatch) {
      const chatId = decodeURIComponent(chatBrowserTelemetryMatch[1]);
      requireChat(chatId);
      const body = await readJsonBody(req, 8 * 1024 * 1024);
      const source = typeof body.source === "string" ? body.source.trim().toLowerCase() : "";
      const tabId = typeof body.tabId === "string" ? body.tabId.trim() : "";
      const summary = browserBridge.ingestTelemetry(chatId, {
        events: Array.isArray(body.events) ? body.events : [],
        navState: body.navState && typeof body.navState === "object" ? body.navState : null,
        source,
        tabId,
      });
      return sendJson(res, 200, { ok: true, summary });
    }

    const chatBrowserConsoleMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/console$/);
    if (chatBrowserConsoleMatch) {
      const chatId = decodeURIComponent(chatBrowserConsoleMatch[1]);
      requireChat(chatId);
      if (method === "GET") {
        const level = urlObj.searchParams.get("level") || "all";
        const source = urlObj.searchParams.get("source") || "all";
        const q = urlObj.searchParams.get("q") || "";
        const limit = Number(urlObj.searchParams.get("limit") || 100);
        const since = Number(urlObj.searchParams.get("since") || 0);
        const logs = browserBridge.getConsoleLogs(chatId, { level, source, q, limit, since });
        return sendJson(res, 200, { ok: true, ...logs, summary: browserBridge.getSummary(chatId) });
      }
      if (method === "DELETE") {
        const summary = browserBridge.clearTelemetry(chatId, { scope: "console" });
        return sendJson(res, 200, { ok: true, summary });
      }
    }

    const chatBrowserNetworkMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/network$/);
    if (chatBrowserNetworkMatch) {
      const chatId = decodeURIComponent(chatBrowserNetworkMatch[1]);
      requireChat(chatId);
      if (method === "GET") {
        const failedParam = urlObj.searchParams.get("failed");
        const failedOnly = failedParam === "1" || failedParam === "true";
        const kind = urlObj.searchParams.get("kind") || "all";
        const source = urlObj.searchParams.get("source") || "all";
        const filter = urlObj.searchParams.get("filter") || "";
        const status = urlObj.searchParams.get("status") || "";
        const limit = Number(urlObj.searchParams.get("limit") || 100);
        const since = Number(urlObj.searchParams.get("since") || 0);
        const logs = browserBridge.getNetworkLogs(chatId, { failedOnly, kind, source, filter, status, limit, since });
        return sendJson(res, 200, { ok: true, ...logs, summary: browserBridge.getSummary(chatId) });
      }
      if (method === "DELETE") {
        const summary = browserBridge.clearTelemetry(chatId, { scope: "network" });
        return sendJson(res, 200, { ok: true, summary });
      }
    }

    const chatBrowserTabsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/tabs$/);
    if (method === "GET" && chatBrowserTabsMatch) {
      const chatId = decodeURIComponent(chatBrowserTabsMatch[1]);
      requireChat(chatId);
      const bg = browserBridge.getBackgroundTabs(chatId);
      const fg = browserBridge.getForegroundTabs(chatId);
      const summary = browserBridge.getSummary(chatId);
      return sendJson(res, 200, {
        ok: true,
        activeForegroundTabId: fg.activeForegroundTabId || summary.activeForegroundTabId || "",
        foregroundTabs: fg.foregroundTabs,
        activeBackgroundTabId: bg.activeBackgroundTabId,
        tabs: bg.tabs,
        foregroundNavState: summary.foregroundNavState,
        backgroundNavState: summary.backgroundNavState,
        summary,
      });
    }

    const chatBrowserTabItemMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/tabs\/([^/]+)$/);
    if (method === "DELETE" && chatBrowserTabItemMatch) {
      const chatId = decodeURIComponent(chatBrowserTabItemMatch[1]);
      const tabId = decodeURIComponent(chatBrowserTabItemMatch[2]).trim();
      requireChat(chatId);
      if (!tabId) return sendJson(res, 400, { ok: false, error: "缺少 tabId 参数" });
      const rawTargetParam = String(urlObj.searchParams.get("target") || "").trim().toLowerCase();
      const skipDispatchParam = String(urlObj.searchParams.get("skipDispatch") || "").trim().toLowerCase();
      const skipDispatch = skipDispatchParam === "1" || skipDispatchParam === "true";

      const bgBefore = browserBridge.getBackgroundTabs(chatId);
      const fgBefore = browserBridge.getForegroundTabs(chatId);
      const hasInBg = bgBefore.tabs.some((t) => t.tabId === tabId);
      const hasInFg = fgBefore.foregroundTabs.some((t) => t.tabId === tabId);
      const isForegroundTarget =
        rawTargetParam === "foreground" ||
        (rawTargetParam !== "background" && !hasInBg && hasInFg);

      if (isForegroundTarget) {
        const closedInfo = browserBridge.closeForegroundTabRecord(chatId, tabId);
        const bgAfter = browserBridge.getBackgroundTabs(chatId);
        if (closedInfo.closed || skipDispatch) {
          const fgTabSummaries = closedInfo.foregroundTabs.map((t) => ({
            tabId: t.tabId,
            url: t.url,
            title: t.title,
            loading: t.loading,
            active: t.active,
            updatedAt: t.updatedAt,
          }));
          const bgTabSummaries = bgAfter.tabs.map((t) => ({
            tabId: t.tabId,
            url: t.url,
            title: t.title,
            loading: t.loading,
            active: t.active,
            updatedAt: t.updatedAt,
          }));
          broadcastSse("browser_telemetry", {
            chatId,
            source: "foreground",
            tabId,
            closedTabId: tabId,
            activeForegroundTabId: closedInfo.activeForegroundTabId,
            foregroundTabs: fgTabSummaries,
            activeBackgroundTabId: bgAfter.activeBackgroundTabId,
            backgroundTabs: bgTabSummaries,
            summary: closedInfo.summary,
            addedConsole: 0,
            addedNetwork: 0,
          });
        }
        chatsRev++;
        return sendJson(res, 200, {
          ok: true,
          target: "foreground",
          closed: closedInfo.closed,
          closedTabId: tabId,
          activeForegroundTabId: closedInfo.activeForegroundTabId,
          foregroundTabs: closedInfo.foregroundTabs,
          activeBackgroundTabId: bgAfter.activeBackgroundTabId,
          tabs: bgAfter.tabs,
          summary: closedInfo.summary,
        });
      }

      let dispatched = false;
      if (!skipDispatch && nativeBrowserClients.size > 0) {
        try {
          await browserBridge.dispatchCommand(chatId, {
            action: "close_tab",
            target: "background",
            tabId,
            params: { tabId },
            timeoutMs: 5000,
          });
          dispatched = true;
        } catch {
          // Fall through to local record cleanup below
        }
      }
      const closedInfo = browserBridge.closeBackgroundTabRecord(chatId, tabId);
      const fgAfter = browserBridge.getForegroundTabs(chatId);
      if (!dispatched && (closedInfo.closed || skipDispatch)) {
        broadcastSse("browser_native_activity", {
          phase: "end",
          cmdId: "",
          chatId,
          action: "close_tab",
          target: "background",
          tabId,
          closedTabId: tabId,
          ok: true,
          error: "",
          url: closedInfo.summary.backgroundNavState?.url || "",
          title: closedInfo.summary.backgroundNavState?.title || "",
          loading: false,
          bringToFront: false,
          newTab: false,
          reuseTab: false,
          activeForegroundTabId: fgAfter.activeForegroundTabId || closedInfo.summary.activeForegroundTabId || "",
          foregroundTabs: fgAfter.foregroundTabs.map((t) => ({
            tabId: t.tabId,
            url: t.url,
            title: t.title,
            loading: t.loading,
            active: t.active,
            updatedAt: t.updatedAt,
          })),
          activeBackgroundTabId: closedInfo.activeBackgroundTabId,
          backgroundTabs: closedInfo.tabs.map((t) => ({
            tabId: t.tabId,
            url: t.url,
            title: t.title,
            loading: t.loading,
            active: t.active,
            updatedAt: t.updatedAt,
          })),
        });
      }
      chatsRev++;
      return sendJson(res, 200, {
        ok: true,
        target: "background",
        closed: dispatched || closedInfo.closed,
        closedTabId: tabId,
        activeForegroundTabId: fgAfter.activeForegroundTabId || closedInfo.summary.activeForegroundTabId || "",
        foregroundTabs: fgAfter.foregroundTabs,
        activeBackgroundTabId: closedInfo.activeBackgroundTabId,
        tabs: closedInfo.tabs,
        summary: closedInfo.summary,
      });
    }

    const chatBrowserStateMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/state$/);
    if (method === "GET" && chatBrowserStateMatch) {
      const chatId = decodeURIComponent(chatBrowserStateMatch[1]);
      requireChat(chatId);
      const isLive =
        urlObj.searchParams.get("live") === "1" || urlObj.searchParams.get("live") === "true";
      const rawTarget = String(urlObj.searchParams.get("target") || "").trim().toLowerCase();
      const target = rawTarget === "foreground" ? "foreground" : "background";
      const tabId = String(urlObj.searchParams.get("tabId") || "").trim();
      if (isLive) {
        await ensureRemoteBrowserLockedUseLease(`远程浏览器状态探测: ${chatId}`);
        const live = await browserBridge.dispatchCommand(chatId, {
          action: "state",
          params: {},
          target,
          tabId,
          timeoutMs: Number(urlObj.searchParams.get("timeoutMs") || 15000),
        });
        const summary = browserBridge.getSummary(chatId);
        return sendJson(res, 200, {
          ok: true,
          summary,
          live,
          ...(live && typeof live === "object" ? live : {}),
        });
      }
      return sendJson(res, 200, { ok: true, summary: browserBridge.getSummary(chatId) });
    }

    const chatBrowserCommandMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/command$/);
    if (method === "POST" && chatBrowserCommandMatch) {
      const chatId = decodeURIComponent(chatBrowserCommandMatch[1]);
      requireChat(chatId);
      const body = await readJsonBody(req);
      const action = String(body.action || "").trim();
      const params = body.params && typeof body.params === "object" ? body.params : {};
      const timeoutMs = body.timeoutMs ? Number(body.timeoutMs) : undefined;
      const rawTarget = (String(body.target || "").trim() || String(params.target || "").trim()).toLowerCase();
      const target = rawTarget === "foreground" ? "foreground" : "background";
      const tabId = String(body.tabId || params.tabId || "").trim();
      const hasBringToFront = body.bringToFront !== undefined || params.bringToFront !== undefined;
      const bringToFront = hasBringToFront ? Boolean(body.bringToFront ?? params.bringToFront) : undefined;
      const newTab = Boolean(body.newTab ?? params.newTab);
      const reuseTab = Boolean(body.reuseTab ?? params.reuseTab);
      const sameTab = Boolean(body.sameTab ?? params.sameTab);
      const silent = Boolean(body.silent || params.silent);
      if (!action) return sendJson(res, 400, { ok: false, error: "缺少 action 参数" });

      if (action === "tabs") {
        const bg = browserBridge.getBackgroundTabs(chatId);
        const fg = browserBridge.getForegroundTabs(chatId);
        const summary = browserBridge.getSummary(chatId);
        return sendJson(res, 200, {
          ok: true,
          result: {
            activeForegroundTabId: fg.activeForegroundTabId || summary.activeForegroundTabId || "",
            foregroundTabs: fg.foregroundTabs,
            activeBackgroundTabId: bg.activeBackgroundTabId,
            tabs: bg.tabs,
            foregroundNavState: summary.foregroundNavState,
            backgroundNavState: summary.backgroundNavState,
          },
          summary,
        });
      }

      if (action === "console") {
        const logs = browserBridge.getConsoleLogs(chatId, {
          level: params.level || "all",
          source: params.source || "all",
          q: params.q || "",
          limit: params.limit ? Number(params.limit) : 100,
          since: params.since ? Number(params.since) : 0,
        });
        return sendJson(res, 200, { ok: true, result: logs, summary: browserBridge.getSummary(chatId) });
      }
      if (action === "network") {
        const logs = browserBridge.getNetworkLogs(chatId, {
          failedOnly: Boolean(params.failedOnly ?? params.failed),
          kind: params.kind || "all",
          source: params.source || "all",
          filter: params.filter || "",
          status: params.status || "",
          limit: params.limit ? Number(params.limit) : 100,
          since: params.since ? Number(params.since) : 0,
        });
        return sendJson(res, 200, { ok: true, result: logs, summary: browserBridge.getSummary(chatId) });
      }
      if (action === "clear_console") {
        const summary = browserBridge.clearTelemetry(chatId, { scope: "console" });
        return sendJson(res, 200, { ok: true, result: { cleared: true, summary }, summary });
      }
      if (action === "clear_network") {
        const summary = browserBridge.clearTelemetry(chatId, { scope: "network" });
        return sendJson(res, 200, { ok: true, result: { cleared: true, summary }, summary });
      }

      const ALLOWED_INTERACTIVE_ACTIONS = new Set([
        "navigate",
        "new_tab",
        "switch_tab",
        "close_tab",
        "reload",
        "back",
        "forward",
        "state",
        "click",
        "type",
        "fill",
        "select",
        "scroll",
        "press_key",
        "wait_for",
        "eval",
        "dom",
        "screenshot",
      ]);
      if (!ALLOWED_INTERACTIVE_ACTIONS.has(action)) {
        return sendJson(res, 400, { ok: false, error: `不支持的浏览器操作: ${action}` });
      }

      await ensureRemoteBrowserLockedUseLease(`远程浏览器指令: ${action}`);
      const result = await browserBridge.dispatchCommand(chatId, {
        action,
        params,
        target,
        tabId,
        ...(hasBringToFront ? { bringToFront } : {}),
        newTab,
        reuseTab,
        sameTab,
        timeoutMs,
        silent,
      });
      if (action === "screenshot" && result?.dataBase64) {
        const saved = collabChats.addResource(chatId, {
          kind: "evidence",
          subtype: "screenshot",
          name: `browser_screenshot_${Date.now()}.png`,
          title: String(params?.title || result.title || "浏览器截图").trim(),
          url: String(result.url || "").trim(),
          dataBase64: result.dataBase64,
          mimeType: "image/png",
          linkedTestId: String(params?.linkedTestId || "").trim(),
          source: "agent",
        });
        return sendJson(res, 200, {
          ok: true,
          result: {
            path: saved.resource.path,
            url: saved.resource.url,
            resourceId: saved.resource.id,
            pageUrl: String(result.url || ""),
            pageTitle: String(result.title || ""),
            hasQrCode: Boolean(saved.resource.meta?.hasQrCode),
            isQrCode: Boolean(saved.resource.meta?.isQrCode),
            qrCropUrl: String(saved.resource.meta?.qrCropUrl || ""),
          },
        });
      }
      return sendJson(res, 200, { ok: true, result });
    }

    const chatBrowserCommandResultMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/command-result$/);
    if (method === "POST" && chatBrowserCommandResultMatch) {
      const chatId = decodeURIComponent(chatBrowserCommandResultMatch[1]);
      requireChat(chatId);
      const body = await readJsonBody(req, 24 * 1024 * 1024);
      const cmdId = String(body.cmdId || "").trim();
      if (!cmdId) return sendJson(res, 400, { ok: false, error: "缺少 cmdId 参数" });
      const target = typeof body.target === "string" ? body.target.trim().toLowerCase() : "";
      const tabId = typeof body.tabId === "string" ? body.tabId.trim() : "";
      const matched = browserBridge.resolveCommandResult(cmdId, {
        ok: body.ok !== false,
        result: body.result ?? null,
        error: String(body.error || ""),
        target,
        tabId,
      });
      if (matched) chatsRev++;
      return sendJson(res, 200, { ok: true, matched });
    }

    const chatBrowserQrsScanMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/qrs\/scan$/);
    if (method === "POST" && chatBrowserQrsScanMatch) {
      const chatId = decodeURIComponent(chatBrowserQrsScanMatch[1]);
      requireChat(chatId);
      const body = await readJsonBody(req);
      const sum = browserBridge.getSummary?.(chatId);
      const target = body.target === "background" || body.target === "foreground"
        ? body.target
        : (sum?.activeForegroundTabId ? "foreground" : sum?.activeBackgroundTabId ? "background" : "foreground");
      const tabId = String(body.tabId || "").trim();
      const qr = await browserQrExtractor.scanTab(chatId, { target, tabId, force: true, trigger: "manual" });
      return sendJson(res, 200, { ok: true, qr, qrs: browserQrExtractor.listActiveQrs(chatId) });
    }

    const chatBrowserQrItemMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/qrs\/([^/]+)$/);
    if (method === "DELETE" && chatBrowserQrItemMatch) {
      const chatId = decodeURIComponent(chatBrowserQrItemMatch[1]);
      const qrKey = decodeURIComponent(chatBrowserQrItemMatch[2]).trim();
      requireChat(chatId);
      const dismissed = browserQrExtractor.dismissQr(chatId, qrKey);
      return sendJson(res, 200, { ok: true, ...dismissed });
    }

    const chatBrowserQrsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/qrs$/);
    if (method === "GET" && chatBrowserQrsMatch) {
      const chatId = decodeURIComponent(chatBrowserQrsMatch[1]);
      requireChat(chatId);
      return sendJson(res, 200, { ok: true, qrs: browserQrExtractor.listActiveQrs(chatId) });
    }

    const chatBrowserWatchResumeMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/watches\/([^/]+)\/resume$/);
    if (method === "POST" && chatBrowserWatchResumeMatch) {
      const chatId = decodeURIComponent(chatBrowserWatchResumeMatch[1]);
      const watchId = decodeURIComponent(chatBrowserWatchResumeMatch[2]).trim();
      requireChat(chatId);
      const existing = browserWatcher.getWatch(watchId);
      if (!existing || existing.chatId !== chatId) {
        return sendJson(res, 404, { ok: false, error: "浏览器监测任务不存在" });
      }
      const resumed = await browserWatcher.manualResumeWatch(watchId);
      if (!resumed) {
        return sendJson(res, 404, { ok: false, error: "浏览器监测任务不存在或已结束" });
      }
      return sendJson(res, 200, {
        ok: true,
        resumed: true,
        watch: resumed.watch,
        matchInfo: resumed.matchInfo,
        watches: browserWatcher.listWatches(chatId),
      });
    }

    const chatBrowserWatchItemMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/watches\/([^/]+)$/);
    if (method === "DELETE" && chatBrowserWatchItemMatch) {
      const chatId = decodeURIComponent(chatBrowserWatchItemMatch[1]);
      const watchId = decodeURIComponent(chatBrowserWatchItemMatch[2]).trim();
      requireChat(chatId);
      const existing = browserWatcher.getWatch(watchId);
      if (existing && existing.chatId !== chatId) {
        return sendJson(res, 404, { ok: false, error: "浏览器监测任务不存在" });
      }
      const cancelledWatch = existing ? browserWatcher.cancelWatch(watchId, { reason: "manual_cancel" }) : null;
      return sendJson(res, 200, {
        ok: true,
        cancelled: Boolean(cancelledWatch),
        watchId,
        watches: browserWatcher.listWatches(chatId),
      });
    }

    const chatBrowserWatchesMatch = pathname.match(/^\/api\/chats\/([^/]+)\/browser\/watches$/);
    if (chatBrowserWatchesMatch) {
      const chatId = decodeURIComponent(chatBrowserWatchesMatch[1]);
      const chat = requireChat(chatId);
      if (method === "GET") {
        return sendJson(res, 200, { ok: true, watches: browserWatcher.listWatches(chatId) });
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        let memberId = String(body.memberId || "").trim();
        let memberLabel = String(body.memberLabel || "").trim();
        if (!memberId) {
          const mod = (chat.members || []).find((m) => m.role === "moderator") || (chat.members || [])[0] || null;
          if (mod) {
            memberId = mod.id || "";
            if (!memberLabel) memberLabel = mod.label || "";
          }
        } else if (!memberLabel) {
          const hit = (chat.members || []).find((m) => m.id === memberId) || null;
          if (hit) memberLabel = hit.label || "";
        }
        try {
          const { watch, replacedWatchId } = browserWatcher.createWatch({
            ...body,
            chatId,
            memberId,
            memberLabel,
          });
          return sendJson(res, 200, {
            ok: true,
            watch,
            replacedWatchId,
            watches: browserWatcher.listWatches(chatId),
          });
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
      }
      if (method === "DELETE") {
        const memberId = String(urlObj.searchParams.get("memberId") || "").trim();
        const cancelledList = browserWatcher.cancelWatchesForChat(chatId, {
          memberId,
          reason: "manual_cancel",
        });
        return sendJson(res, 200, {
          ok: true,
          cancelledCount: cancelledList.length,
          watches: browserWatcher.listWatches(chatId),
        });
      }
    }

    const chatRefContextMatch = pathname.match(/^\/api\/chats\/([^/]+)\/reference-context$/);
    if (method === "GET" && chatRefContextMatch) {
      const chatId = decodeURIComponent(chatRefContextMatch[1]);
      const query = String(urlObj.searchParams.get("q") || urlObj.searchParams.get("query") || "").trim();
      const maxMessagesRaw = urlObj.searchParams.get("maxMessages");
      const maxCharsRaw = urlObj.searchParams.get("maxChars");
      const opts = { query };
      if (maxMessagesRaw !== null && maxMessagesRaw !== "") {
        const n = Number(maxMessagesRaw);
        if (Number.isFinite(n)) opts.maxMessages = n;
      }
      if (maxCharsRaw !== null && maxCharsRaw !== "") {
        const n = Number(maxCharsRaw);
        if (Number.isFinite(n)) opts.maxChars = n;
      }
      const ctx = collabChats.getChatReferenceContext(chatId, opts);
      if (!ctx) return sendJson(res, 404, { ok: false, error: `Chat not found: ${chatId}` });
      return sendJson(res, 200, { ok: true, ...ctx });
    }

    const chatMsgWorkLogMatch = pathname.match(/^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/worklog$/);
    if (method === "GET" && chatMsgWorkLogMatch) {
      return perfRoutes.handleGetMessageWorkLog(req, res, decodeURIComponent(chatMsgWorkLogMatch[1]), decodeURIComponent(chatMsgWorkLogMatch[2]));
    }
    const chatSingleMatch = pathname.match(/^\/api\/chats\/([^/]+)$/);
    if (chatSingleMatch) {
      const chatId = decodeURIComponent(chatSingleMatch[1]);
      if (method === "GET") {
        return perfRoutes.handleGetChatSingle(req, res, urlObj, chatId);
      }
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const chat = collabChats.updateChat(chatId, body);
        return sendJson(res, 200, { ok: true, chat });
      }
      if (method === "DELETE") {
        const cleanup = urlObj.searchParams.get("cleanup") !== "false";
        const deleted = await collabChats.deleteChat(chatId, { cleanupWorktree: cleanup });
        return sendJson(res, 200, { ok: true, deleted });
      }
    }

    if (
      await handleLockedUseRoute({
        req,
        res,
        method,
        pathname,
        readJsonBody,
        sendJson,
        lockedUseManager,
        collabChats,
        getRawConfig: () => rawConfig,
        saveAndReloadConfig,
        getBrowserStreamWsServer: () => browserStreamWsServer,
        clearRemoteBrowserCmdIdleTimer,
      })
    ) {
      return;
    }

    if (method === "GET" && pathname === "/api/remote/info") {
      return sendJson(res, 200, buildRemoteInfoPayload(req._remoteAuth?.session?.id || null));
    }

    if (method === "PUT" && pathname === "/api/remote/settings") {
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: "Request body must be a JSON object" });
      }
      const nextRemote = normalizeRemoteCfg(rawConfig.remoteAccess);
      if (body.password !== undefined && body.password !== null && body.password !== "") {
        if (typeof body.password !== "string" || body.password.length < 6) {
          return sendJson(res, 400, { ok: false, error: "Password must be at least 6 characters" });
        }
        nextRemote.passwordHash = await hashPasswordAsync(body.password);
      }
      if (body.enabled !== undefined) {
        nextRemote.enabled = Boolean(body.enabled);
      }
      if (body.host !== undefined) {
        const nextHost = String(body.host || "").trim();
        if (!nextHost || /[\s/@\\]/.test(nextHost)) {
          return sendJson(res, 400, { ok: false, error: "Invalid bind host" });
        }
        nextRemote.host = nextHost;
      }
      if (body.tunnelPort !== undefined) {
        const tp = Number(body.tunnelPort);
        const validTunnelPort = Number.isInteger(tp) && (tp === 0 || (tp >= 1024 && tp <= 65535));
        if (!validTunnelPort) {
          return sendJson(res, 400, { ok: false, error: "tunnelPort must be 0 or between 1024 and 65535" });
        }
        nextRemote.tunnelPort = tp;
      }
      if (body.publicBaseUrl !== undefined) {
        const normalizedUrl = normalizePublicBaseUrl(body.publicBaseUrl);
        if (normalizedUrl === null) {
          return sendJson(res, 400, { ok: false, error: "publicBaseUrl must be empty or a valid http(s) URL" });
        }
        nextRemote.publicBaseUrl = normalizedUrl;
      }
      if (body.allowLoopbackBypass !== undefined) {
        nextRemote.allowLoopbackBypass = Boolean(body.allowLoopbackBypass);
      }
      if (body.sessionTtlDays !== undefined) {
        const days = Number(body.sessionTtlDays);
        if (!Number.isFinite(days) || days < 1 || days > 365) {
          return sendJson(res, 400, { ok: false, error: "sessionTtlDays must be between 1 and 365" });
        }
        nextRemote.sessionTtlDays = Math.floor(days);
      }
      if (body.tls && typeof body.tls === "object" && !Array.isArray(body.tls)) {
        const nextTls = { ...nextRemote.tls };
        if (body.tls.enabled !== undefined) nextTls.enabled = Boolean(body.tls.enabled);
        if (body.tls.port !== undefined) {
          const p = Number(body.tls.port);
          if (!Number.isInteger(p) || p < 0 || p > 65535) {
            return sendJson(res, 400, { ok: false, error: "Invalid TLS port" });
          }
          nextTls.port = p;
        }
        if (body.tls.certPath !== undefined) nextTls.certPath = String(body.tls.certPath || "").trim();
        if (body.tls.keyPath !== undefined) nextTls.keyPath = String(body.tls.keyPath || "").trim();
        nextRemote.tls = nextTls;
      }
      if (nextRemote.enabled && !nextRemote.passwordHash) {
        return sendJson(res, 400, { ok: false, error: "Password is required before enabling remote access" });
      }
      await saveAndReloadConfig({ ...rawConfig, remoteAccess: nextRemote });
      return sendJson(res, 200, buildRemoteInfoPayload(req._remoteAuth?.session?.id || null));
    }

    if (method === "POST" && pathname === "/api/remote/password") {
      const body = await readJsonBody(req);
      const password = body?.password;
      if (typeof password !== "string" || password.length < 6) {
        return sendJson(res, 400, { ok: false, error: "Password must be at least 6 characters" });
      }
      const nextRemote = normalizeRemoteCfg(rawConfig.remoteAccess);
      nextRemote.passwordHash = await hashPasswordAsync(password);
      await saveAndReloadConfig({ ...rawConfig, remoteAccess: nextRemote });
      return sendJson(res, 200, { ok: true, hasPassword: true });
    }

    if (method === "POST" && pathname === "/api/remote/pair") {
      const body = await readJsonBody(req);
      const reqOpts = req._remoteReqOpts || {};
      const proto = isSecureRequest(req, { trustProxyClientIp: Boolean(reqOpts.trustProxyClientIp) }) ? "https" : "http";
      let baseUrl = "";
      if (body?.baseUrl !== undefined && body?.baseUrl !== null && String(body.baseUrl).trim() !== "") {
        const normalizedExplicit = normalizePublicBaseUrl(body.baseUrl);
        if (!normalizedExplicit) {
          return sendJson(res, 400, { ok: false, error: "baseUrl must be a valid http or https URL" });
        }
        baseUrl = normalizedExplicit;
      } else {
        const currentRemote = normalizeRemoteCfg(rawConfig.remoteAccess);
        if (currentRemote.publicBaseUrl) {
          baseUrl = currentRemote.publicBaseUrl;
        } else {
          const lan = getLanAddresses({ port: actualListeningPort, protocol: "http" });
          if (lan.length > 0) {
            baseUrl = lan[0].url;
          } else {
            const xfh = reqOpts.trustProxyClientIp
              ? String(req.headers["x-forwarded-host"] || "")
                  .split(",")[0]
                  .trim()
              : "";
            const reqHostHeader = xfh || String(req.headers.host || "").trim();
            baseUrl = `${proto}://${reqHostHeader || `127.0.0.1:${actualListeningPort}`}`;
          }
        }
      }
      if (baseUrl.length > 180) {
        return sendJson(res, 400, { ok: false, error: "baseUrl is too long for QR code" });
      }
      const pair = remoteAuth.createPairTicket({ baseUrl });
      return sendJson(res, 200, {
        ok: true,
        ticket: pair.ticket,
        pairUrl: pair.pairUrl,
        qrSvg: pair.qrSvg,
        expiresAt: pair.expiresAt,
      });
    }

    if (method === "DELETE" && pathname === "/api/remote/sessions") {
      const revokedCount = remoteAuth.revokeAllSessions();
      closeRevokedSseClients(null);
      browserStreamWsServer?.closeRevokedSessions?.(null);
      return sendJson(res, 200, { ok: true, revokedCount });
    }

    const remoteSessionMatch = pathname.match(/^\/api\/remote\/sessions\/([^/]+)$/);
    if (method === "DELETE" && remoteSessionMatch) {
      const targetId = decodeURIComponent(remoteSessionMatch[1]);
      const revokedCount = remoteAuth.revokeSessionById(targetId);
      if (revokedCount > 0) {
        closeRevokedSseClients(targetId);
        browserStreamWsServer?.closeRevokedSessions?.(targetId);
      }
      return sendJson(res, 200, { ok: true, revokedCount });
    }

    if (method === "GET" && pathname === "/api/push/config") {
      const cfg = webPushManager.getPublicConfig();
      return sendJson(res, 200, {
        ok: true,
        enabled: true,
        publicKey: cfg.vapidPublicKey,
        ...cfg,
      });
    }

    if (method === "POST" && pathname === "/api/push/subscribe") {
      const body = await readJsonBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: "Request body must be a JSON object" });
      }
      const nested =
        body.subscription && typeof body.subscription === "object" && !Array.isArray(body.subscription)
          ? body.subscription
          : null;
      const endpoint = nested ? nested.endpoint : body.endpoint;
      const keys = nested ? nested.keys : body.keys;
      const deviceLabel = body.deviceLabel ?? body.deviceName ?? "";
      const userAgent =
        body.userAgent !== undefined && body.userAgent !== null && String(body.userAgent).trim() !== ""
          ? String(body.userAgent)
          : String(req.headers["user-agent"] || "");
      try {
        const subscription = webPushManager.subscribe({
          endpoint,
          keys,
          deviceLabel,
          userAgent,
        });
        const cfg = webPushManager.getPublicConfig();
        return sendJson(res, 200, {
          ok: true,
          subscription,
          ...cfg,
        });
      } catch (err) {
        return sendJson(res, 400, {
          ok: false,
          error: err?.message || "Invalid push subscription",
          code: err?.code || "INVALID_PUSH_SUBSCRIPTION",
        });
      }
    }

    if (method === "POST" && pathname === "/api/push/unsubscribe") {
      const body = await readJsonBody(req);
      if (body && (typeof body !== "object" || Array.isArray(body))) {
        return sendJson(res, 400, { ok: false, error: "Request body must be a JSON object" });
      }
      const nested =
        body?.subscription && typeof body.subscription === "object" && !Array.isArray(body.subscription)
          ? body.subscription
          : null;
      const id = body?.id;
      const endpoint = body?.endpoint ?? nested?.endpoint;
      const result = webPushManager.unsubscribe({ id, endpoint });
      const cfg = webPushManager.getPublicConfig();
      return sendJson(res, 200, {
        ok: true,
        removed: result.removed,
        ...cfg,
      });
    }

    if (method === "POST" && pathname === "/api/push/test") {
      const body = await readJsonBody(req);
      if (body && (typeof body !== "object" || Array.isArray(body))) {
        return sendJson(res, 400, { ok: false, error: "Request body must be a JSON object" });
      }
      const chatId = String(body?.chatId || "").trim();
      const testUrl =
        body?.url !== undefined
          ? body.url
          : chatId
            ? `/?chatId=${encodeURIComponent(chatId)}`
            : "/";
      const result = await webPushManager.sendTest({
        id: body?.id,
        endpoint: body?.endpoint,
        title: body?.title,
        subtitle: body?.subtitle,
        body: body?.body,
        chatId,
        url: testUrl,
      });
      return sendJson(res, 200, {
        ok: true,
        ...result,
      });
    }

    const chatDistillMatch = pathname.match(/^\/api\/chats\/([^/]+)\/distill-memory$/);
    if (method === "POST" && chatDistillMatch) {
      const chatId = decodeURIComponent(chatDistillMatch[1]);
      const rawChat = collabChats.getRawChat(chatId);
      if (!rawChat) {
        return sendJson(res, 404, { ok: false, error: `Chat not found: ${chatId}` });
      }
      const body = await readJsonBody(req);
      const outcome = await memoryDistiller.distillChat(rawChat, {
        reason: "manual",
        force: Boolean(body.force),
        bypassMinDelta: true,
      });
      return sendJson(res, outcome.ok === false ? 500 : 200, {
        ...outcome,
        stats: memoryStore.getStats(),
      });
    }

    if (method === "GET" && pathname === "/api/memories/distill-logs") {
      const limit = Number(urlObj.searchParams.get("limit") || 50);
      return sendJson(res, 200, {
        ok: true,
        logs: memoryStore.getDistillLogs(limit),
      });
    }

    if (method === "GET" && pathname === "/api/memories") {
      const statusParam = urlObj.searchParams.get("status") || "";
      const kindParam = urlObj.searchParams.get("kind") || "";
      const scopeParam = urlObj.searchParams.get("scope") || "";
      const repoParam = urlObj.searchParams.get("repoKey") || "";
      const roleParam = urlObj.searchParams.get("role") || "";
      const qParam = urlObj.searchParams.get("q") || "";
      const includeContent = urlObj.searchParams.get("includeContent") !== "false";
      const limit = Number(urlObj.searchParams.get("limit") || 100);
      const offset = Number(urlObj.searchParams.get("offset") || 0);
      const result = memoryStore.listMemories({
        status: statusParam,
        kind: kindParam,
        scope: scopeParam,
        repoKey: repoParam,
        role: roleParam,
        q: qParam,
        includeContent,
        limit,
        offset,
      });
      return sendJson(res, 200, {
        ok: true,
        ...result,
        stats: memoryStore.getStats(),
        distiller: memoryDistiller.getStatus(),
        config: normalizeMemoryConfig(rawConfig.memory || {}),
        latestBackup: getLatestActiveBackup(memoryStore),
      });
    }

    if (method === "POST" && pathname === "/api/memories") {
      const body = await readJsonBody(req);
      const created = memoryStore.createMemory(body, {
        sourceType: body.sourceType || "manual",
        evidence: body.evidence || null,
      });
      return sendJson(res, 201, {
        ok: true,
        memory: created.memory,
        redactedCount: created.redactedCount,
        stats: memoryStore.getStats(),
      });
    }

    if (method === "POST" && pathname === "/api/memories/batch") {
      const body = await readJsonBody(req);
      const ids = body?.ids;
      const action = String(body?.action || "").trim().toLowerCase();
      if (!Array.isArray(ids)) {
        return sendJson(res, 400, { ok: false, error: "ids 必须为数组" });
      }
      if (!["approve", "archive", "delete"].includes(action)) {
        return sendJson(res, 400, { ok: false, error: "action 必须为 approve | archive | delete" });
      }
      const seqBefore = memoryEventSeq;
      const result = memoryStore.batchUpdateMemories({ ids, action });
      const stats = memoryStore.getStats();
      const count = (result.updatedIds?.length || 0) + (result.deletedIds?.length || 0);
      if (memoryEventSeq === seqBefore) {
        broadcastSse("memory_updated", {
          action: `batch_${action}`,
          updatedIds: result.updatedIds || [],
          deletedIds: result.deletedIds || [],
          stats,
        });
        scheduleStatusBroadcast();
      }
      return sendJson(res, 200, {
        ok: true,
        ...result,
        count,
        stats,
      });
    }

    if (method === "POST" && pathname === "/api/memories/hygiene/analyze") {
      const body = await readJsonBody(req);
      const memCfg = normalizeMemoryConfig(rawConfig.memory || {});
      const report = await analyzeMemoryHygiene(memoryStore, {
        useLlm: Boolean(body?.useLlm),
        runLlm: options.runHygieneLlm || null,
        agyBin: rawConfig.agent?.agyBin || "agy",
        distillModel: memCfg.distillModel,
        repoMap: rawConfig.mrReview?.repoMap || {},
      });
      return sendJson(res, 200, {
        ...report,
        ok: true,
        latestBackup: report.latestBackup ?? getLatestActiveBackup(memoryStore),
        stats: memoryStore.getStats(),
      });
    }

    if (method === "POST" && pathname === "/api/memories/hygiene/apply") {
      const body = await readJsonBody(req);
      const proposals = body?.proposals;
      if (!Array.isArray(proposals) || proposals.length === 0) {
        return sendJson(res, 400, { ok: false, error: "proposals 必须为非空数组" });
      }
      const applied = applyMemoryHygieneProposals(memoryStore, proposals);
      const stats = memoryStore.getStats();
      const latestBackup = getLatestActiveBackup(memoryStore);
      broadcastSse("memory_updated", {
        action: "hygiene_applied",
        appliedCount: applied.appliedCount,
        backupId: applied.backupId,
        latestBackup,
        stats,
      });
      scheduleStatusBroadcast();
      return sendJson(res, 200, {
        ok: true,
        ...applied,
        latestBackup,
        stats,
      });
    }

    if (method === "GET" && pathname === "/api/memories/hygiene/backups") {
      return sendJson(res, 200, {
        ok: true,
        backups: listMemoryBackups(memoryStore),
      });
    }

    if (method === "POST" && pathname === "/api/memories/hygiene/rollback") {
      const body = await readJsonBody(req);
      const backupId = String(body?.backupId || "").trim();
      if (!backupId) {
        return sendJson(res, 400, { ok: false, error: "backupId 不能为空" });
      }
      let restored;
      try {
        restored = rollbackMemoryBackup(memoryStore, backupId);
      } catch (err) {
        const msg = String(err?.message || "回滚失败");
        const statusCode = /not found/i.test(msg) ? 404 : 400;
        return sendJson(res, statusCode, { ok: false, error: msg });
      }
      const stats = memoryStore.getStats();
      const nextLatestBackup = restored.latestBackup ?? getLatestActiveBackup(memoryStore);
      broadcastSse("memory_updated", {
        action: "hygiene_rollback",
        rolledBackBackupId: backupId,
        latestBackup: nextLatestBackup,
        restoredCount: restored.restoredCount,
        stats,
      });
      scheduleStatusBroadcast();
      return sendJson(res, 200, {
        ok: true,
        ...restored,
        latestBackup: nextLatestBackup,
        stats,
      });
    }

    const memExportMatch = pathname.match(/^\/api\/memories\/([^/]+)\/export-agy$/);
    if (method === "POST" && memExportMatch) {
      const memId = decodeURIComponent(memExportMatch[1]);
      const mem = memoryStore.getMemory(memId);
      if (!mem) {
        return sendJson(res, 404, { ok: false, error: `Memory not found: ${memId}` });
      }
      const body = await readJsonBody(req);
      const exported = exportMemoryToAntigravity(mem, {
        format: body.format || "",
        targetScope: body.targetScope || "",
        repoMap: rawConfig.mrReview?.repoMap || {},
        repoPath: body.repoPath || "",
        homeDir: options.homeDir || undefined,
        dryRun: Boolean(body.dryRun),
      });
      return sendJson(res, 200, exported);
    }

    const memSingleMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
    if (memSingleMatch) {
      const memId = decodeURIComponent(memSingleMatch[1]);
      if (method === "GET") {
        const mem = memoryStore.getMemory(memId);
        if (!mem) return sendJson(res, 404, { ok: false, error: `Memory not found: ${memId}` });
        return sendJson(res, 200, { ok: true, memory: mem });
      }
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const updated = memoryStore.updateMemory(memId, body, {
          bumpVersion: body.bumpVersion !== false,
        });
        if (!updated) return sendJson(res, 404, { ok: false, error: `Memory not found: ${memId}` });
        return sendJson(res, 200, {
          ok: true,
          memory: updated.memory,
          redactedCount: updated.redactedCount,
          stats: memoryStore.getStats(),
        });
      }
      if (method === "DELETE") {
        const deleted = memoryStore.deleteMemory(memId);
        if (!deleted) return sendJson(res, 404, { ok: false, error: `Memory not found: ${memId}` });
        return sendJson(res, 200, { ok: true, deleted: true, stats: memoryStore.getStats() });
      }
    }

    if (method === "GET" && pathname === "/api/config") {
      return sendJson(res, 200, { ok: true, configPath, config: redactConfigForClient(rawConfig) });
    }

    if (method === "PUT" && pathname === "/api/config") {
      const body = await readJsonBody(req);
      const incoming = body.config && typeof body.config === "object" ? body.config : body;
      if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
        return sendJson(res, 400, { ok: false, error: "Config must be a JSON object" });
      }
      const nextCfg = { ...incoming };
      if (nextCfg.providers === undefined && rawConfig?.providers) {
        nextCfg.providers = normalizeProvidersConfig(rawConfig.providers);
      } else if (nextCfg.providers && typeof nextCfg.providers === "object" && !Array.isArray(nextCfg.providers)) {
        nextCfg.providers = normalizeProvidersConfig(nextCfg.providers);
      }
      if (nextCfg.voice === undefined && rawConfig?.voice !== undefined) {
        nextCfg.voice = normalizeVoiceConfig(rawConfig.voice);
      } else if (nextCfg.voice !== undefined) {
        nextCfg.voice = normalizeVoiceConfig(nextCfg.voice);
      }
      if (nextCfg.lockedUse === undefined && rawConfig?.lockedUse !== undefined) {
        nextCfg.lockedUse = normalizeLockedUseConfig(rawConfig.lockedUse);
      } else if (nextCfg.lockedUse !== undefined) {
        nextCfg.lockedUse = normalizeLockedUseConfig(nextCfg.lockedUse);
      }
      const existingHash = String(rawConfig?.remoteAccess?.passwordHash || "").trim();
      if (nextCfg.remoteAccess && typeof nextCfg.remoteAccess === "object" && !Array.isArray(nextCfg.remoteAccess)) {
        const nextRemote = { ...nextCfg.remoteAccess };
        delete nextRemote.hasPassword;
        if (!String(nextRemote.passwordHash || "").trim() && existingHash) {
          nextRemote.passwordHash = existingHash;
        }
        nextCfg.remoteAccess = nextRemote;
      } else if (nextCfg.remoteAccess === undefined && rawConfig?.remoteAccess) {
        nextCfg.remoteAccess = { ...rawConfig.remoteAccess };
      }
      // Preserve redacted token fields across plugin config sections unless explicitly replaced or cleared
      const sectionKeys = new Set([
        ...Object.keys(rawConfig && typeof rawConfig === "object" ? rawConfig : {}),
        ...Object.keys(nextCfg),
      ]);
      for (const secKey of sectionKeys) {
        if (secKey === "remoteAccess") continue;
        const prevSec = rawConfig?.[secKey];
        const incSec = nextCfg[secKey];
        const prevHasTokenField = Boolean(
          prevSec && typeof prevSec === "object" && !Array.isArray(prevSec) && typeof prevSec.token === "string",
        );
        const incHasTokenControl = Boolean(
          incSec &&
            typeof incSec === "object" &&
            !Array.isArray(incSec) &&
            ("token" in incSec || "hasToken" in incSec || "clearToken" in incSec),
        );
        if (!prevHasTokenField && !incHasTokenControl) continue;
        if (incSec && typeof incSec === "object" && !Array.isArray(incSec)) {
          const merged = { ...incSec };
          const shouldClearToken = merged.clearToken === true;
          delete merged.hasToken;
          delete merged.clearToken;
          const incomingToken = String(merged.token || "").trim();
          const existingToken = prevHasTokenField ? String(prevSec.token || "").trim() : "";
          if (shouldClearToken) {
            merged.token = "";
          } else if (incomingToken) {
            merged.token = incomingToken;
          } else if (existingToken) {
            merged.token = existingToken;
          } else {
            merged.token = "";
          }
          nextCfg[secKey] = merged;
        } else if (incSec === undefined && prevHasTokenField) {
          nextCfg[secKey] = { ...prevSec };
        }
      }
      const combinedStatus = await saveAndReloadConfig(nextCfg);
      return sendJson(res, 200, { ok: true, config: redactConfigForClient(rawConfig), status: combinedStatus });
    }

    if (method === "POST" && pathname === "/api/voice/refine") {
      const body = await readJsonBody(req);
      const rawText = typeof body?.rawText === "string" ? body.rawText : "";
      if (!rawText.trim()) {
        return sendJson(res, 400, { ok: false, error: "rawText is required" });
      }

      const abortController = new AbortController();
      const triggerAbort = (reason) => {
        if (!abortController.signal.aborted) {
          abortController.abort(new Error(reason));
        }
      };
      const onReqAborted = () => triggerAbort("Client aborted voice refine request");
      const onReqClose = () => {
        if (!req.complete || (!res.writableFinished && req.socket?.destroyed)) {
          triggerAbort("Client closed voice refine request");
        }
      };
      const onResClose = () => {
        if (!res.writableFinished) {
          triggerAbort("Client disconnected before voice refine completed");
        }
      };
      req.on("aborted", onReqAborted);
      req.on("close", onReqClose);
      res.on("close", onResClose);

      try {
        const result = await voiceRefiner.refine(
          {
            rawText,
            mode: body.mode,
            chatId: typeof body.chatId === "string" ? body.chatId : "",
            beforeText: typeof body.beforeText === "string" ? body.beforeText : "",
            afterText: typeof body.afterText === "string" ? body.afterText : "",
            cwd: typeof body.cwd === "string" ? body.cwd : "",
            workspaceName: typeof body.workspaceName === "string" ? body.workspaceName : "",
            workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : "",
            lang: typeof body.lang === "string" ? body.lang : "",
            model: typeof body.model === "string" ? body.model : "",
            force: body.force === true,
          },
          { signal: abortController.signal },
        );
        if (res.writableEnded || res.destroyed) return;
        return sendJson(res, 200, result);
      } finally {
        req.off("aborted", onReqAborted);
        req.off("close", onReqClose);
        res.off("close", onResClose);
      }
    }

    // Historical / live agy conversation thinking + tool trace reader
    const convTraceMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/trace$/);
    if (method === "GET" && convTraceMatch) {
      const convId = decodeURIComponent(convTraceMatch[1]);
      const trace = readConversationTranscriptWorkLog(convId);
      return sendJson(res, 200, { ok: true, trace });
    }

    if (method === "GET" && pathname === "/api/logs") {
      const limit = Number(urlObj.searchParams.get("limit") || 150);
      return sendJson(res, 200, { ok: true, logs: recentLogs.slice(-limit) });
    }

    const pluginHandled = await pluginHost.handleHttpRequest(req, res, {
      sendJson,
      readJsonBody,
      bridge,
      collabChats,
      codeReviewGateway,
      get rawConfig() {
        return rawConfig;
      },
      getRawConfig: () => rawConfig,
      getCombinedStatus,
      persistConfig: async (patchOrUpdater) => {
        const nextCfg =
          typeof patchOrUpdater === "function"
            ? await patchOrUpdater(rawConfig)
            : {
                ...(rawConfig || {}),
                ...(patchOrUpdater && typeof patchOrUpdater === "object" ? patchOrUpdater : {}),
              };
        return saveAndReloadConfig(nextCfg);
      },
      persistRawConfigSection: async (sectionKey, nextValue) => {
        const key = String(sectionKey || "").trim();
        if (!key) throw new Error("sectionKey is required");
        rawConfig = {
          ...(rawConfig || {}),
          [key]: nextValue,
        };
        persistRawConfigAtomic(rawConfig);
        if (bridge.config && typeof bridge.config === "object") {
          bridge.config = {
            ...bridge.config,
            [key]: nextValue,
          };
        }
        const ch = bridge.getChannelByConfigKey?.(key);
        if (ch?.reloadConfig) {
          await ch.reloadConfig(nextValue);
        }
        return rawConfig;
      },
      runCommandAsync: execCommandAsync,
      refreshChannelSessions,
      emitStatusNow,
      syncSessionTitles: syncSessionTitlesFromBindings,
      profile,
      logger,
    });
    if (pluginHandled) return;

    return sendJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` });
  };

  const staticAssetCache = new Map(); // filePath -> { mtimeMs, size, contentType, etag, raw, gz, br }
  let indexHtmlCache = null; // { mtimeKey, etag, raw, gz, br }

  const VERSIONED_UI_ASSETS = [
    { name: "styles.css", attr: "href", re: /href="\/styles\.css(?:\?[^"]*)?"/ },
    { name: "mobile.css", attr: "href", re: /href="\/mobile\.css(?:\?[^"]*)?"/ },
    { name: "app.js", attr: "src", re: /src="\/app\.js(?:\?[^"]*)?"/ },
    { name: "workbench.css", attr: "href", re: /href="\/workbench\.css(?:\?[^"]*)?"/ },
    { name: "workbench.js", attr: "src", re: /src="\/workbench\.js(?:\?[^"]*)?"/ },
    { name: "browser-watch-ui.css", attr: "href", re: /href="\/browser-watch-ui\.css(?:\?[^"]*)?"/ },
    { name: "browser-watch-ui.js", attr: "src", re: /src="\/browser-watch-ui\.js(?:\?[^"]*)?"/ },
    { name: "remote-browser-stage.css", attr: "href", re: /href="\/remote-browser-stage\.css(?:\?[^"]*)?"/ },
    { name: "remote-browser-stage.js", attr: "src", re: /src="\/remote-browser-stage\.js(?:\?[^"]*)?"/ },
    { name: "locked-use-panel.css", attr: "href", re: /href="\/locked-use-panel\.css(?:\?[^"]*)?"/ },
    { name: "locked-use-panel.js", attr: "src", re: /src="\/locked-use-panel\.js(?:\?[^"]*)?"/ },
    { name: "pwa-push.css", attr: "href", re: /href="\/pwa-push\.css(?:\?[^"]*)?"/ },
    { name: "pwa-push.js", attr: "src", re: /src="\/pwa-push\.js(?:\?[^"]*)?"/ },
    { name: "global-search.css", attr: "href", re: /href="\/global-search\.css(?:\?[^"]*)?"/ },
    { name: "global-search.js", attr: "src", re: /src="\/global-search\.js(?:\?[^"]*)?"/ },
    { name: "chat-ref-picker.css", attr: "href", re: /href="\/chat-ref-picker\.css(?:\?[^"]*)?"/ },
    { name: "chat-ref-picker.js", attr: "src", re: /src="\/chat-ref-picker\.js(?:\?[^"]*)?"/ },
    { name: "memory-panel.css", attr: "href", re: /href="\/memory-panel\.css(?:\?[^"]*)?"/ },
    { name: "memory-panel.js", attr: "src", re: /src="\/memory-panel\.js(?:\?[^"]*)?"/ },
    { name: "ask-user-question.css", attr: "href", re: /href="\/ask-user-question\.css(?:\?[^"]*)?"/ },
    { name: "ask-user-question.js", attr: "src", re: /src="\/ask-user-question\.js(?:\?[^"]*)?"/ },
    { name: "next-steps.css", attr: "href", re: /href="\/next-steps\.css(?:\?[^"]*)?"/ },
    { name: "next-steps.js", attr: "src", re: /src="\/next-steps\.js(?:\?[^"]*)?"/ },
    { name: "selection-comment.css", attr: "href", re: /href="\/selection-comment\.css(?:\?[^"]*)?"/ },
    { name: "selection-comment.js", attr: "src", re: /src="\/selection-comment\.js(?:\?[^"]*)?"/ },
    { name: "sidebar-context-menu.js", attr: "src", re: /src="\/sidebar-context-menu\.js(?:\?[^"]*)?"/ },
    { name: "automations-panel.css", attr: "href", re: /href="\/automations-panel\.css(?:\?[^"]*)?"/ },
    { name: "automations-panel.js", attr: "src", re: /src="\/automations-panel\.js(?:\?[^"]*)?"/ },
    { name: "extensions-panel.css", attr: "href", re: /href="\/extensions-panel\.css(?:\?[^"]*)?"/ },
    { name: "extensions-panel.js", attr: "src", re: /src="\/extensions-panel\.js(?:\?[^"]*)?"/ },
    { name: "inbox-panel.css", attr: "href", re: /href="\/inbox-panel\.css(?:\?[^"]*)?"/ },
    { name: "inbox-panel.js", attr: "src", re: /src="\/inbox-panel\.js(?:\?[^"]*)?"/ },
    { name: "vendor/xterm/xterm.css", attr: "href", re: /href="\/vendor\/xterm\/xterm\.css(?:\?[^"]*)?"/ },
    { name: "vendor/xterm/xterm.js", attr: "src", re: /src="\/vendor\/xterm\/xterm\.js(?:\?[^"]*)?"/ },
    { name: "vendor/xterm/addon-fit.js", attr: "src", re: /src="\/vendor\/xterm\/addon-fit\.js(?:\?[^"]*)?"/ },
    { name: "vendor/xterm/addon-web-links.js", attr: "src", re: /src="\/vendor\/xterm\/addon-web-links\.js(?:\?[^"]*)?"/ },
    { name: "terminal-tab.css", attr: "href", re: /href="\/terminal-tab\.css(?:\?[^"]*)?"/ },
    { name: "terminal-tab.js", attr: "src", re: /src="\/terminal-tab\.js(?:\?[^"]*)?"/ },
    { name: "permission-dock.css", attr: "href", re: /href="\/permission-dock\.css(?:\?[^"]*)?"/ },
    { name: "permission-dock.js", attr: "src", re: /src="\/permission-dock\.js(?:\?[^"]*)?"/ },
    { name: "context-meter.css", attr: "href", re: /href="\/context-meter\.css(?:\?[^"]*)?"/ },
    { name: "context-meter.js", attr: "src", re: /src="\/context-meter\.js(?:\?[^"]*)?"/ },
    { name: "voice-input.css", attr: "href", re: /href="\/voice-input\.css(?:\?[^"]*)?"/ },
    { name: "voice-input.js", attr: "src", re: /src="\/voice-input\.js(?:\?[^"]*)?"/ },
    { name: "file-mention-picker.js", attr: "src", re: /src="\/file-mention-picker\.js(?:\?[^"]*)?"/ },
    { name: "mermaid-lite.js", attr: "src", re: /src="\/mermaid-lite\.js(?:\?[^"]*)?"/ },
    { name: "modules/stream-bubble.css", attr: "href", re: /href="\/modules\/stream-bubble\.css(?:\?[^"]*)?"/ },
    { name: "modules/bootstrap.js", attr: "src", re: /src="\/modules\/bootstrap\.js(?:\?[^"]*)?"/ },
    { name: "modules/sse-delta-client.js", attr: "src", re: /src="\/modules\/sse-delta-client\.js(?:\?[^"]*)?"/ },
    { name: "modules/stream-bubble.js", attr: "src", re: /src="\/modules\/stream-bubble\.js(?:\?[^"]*)?"/ },
    { name: "modules/timeline-virtualizer.js", attr: "src", re: /src="\/modules\/timeline-virtualizer\.js(?:\?[^"]*)?"/ },
    { name: "modules/dom-patcher.js", attr: "src", re: /src="\/modules\/dom-patcher\.js(?:\?[^"]*)?"/ },
    { name: "modules/perf-hud.js", attr: "src", re: /src="\/modules\/perf-hud\.js(?:\?[^"]*)?"/ },
    { name: "usage-charts.js", attr: "src", re: /src="\/usage-charts\.js(?:\?[^"]*)?"/ },
    { name: "usage-panel.css", attr: "href", re: /href="\/usage-panel\.css(?:\?[^"]*)?"/ },
    { name: "usage-panel.js", attr: "src", re: /src="\/usage-panel\.js(?:\?[^"]*)?"/ },
    { name: "hooks-panel.css", attr: "href", re: /href="\/hooks-panel\.css(?:\?[^"]*)?"/ },
    { name: "hooks-panel.js", attr: "src", re: /src="\/hooks-panel\.js(?:\?[^"]*)?"/ },
    { name: "project-group-helper.js", attr: "src", re: /src="\/project-group-helper\.js(?:\?[^"]*)?"/ },
    { name: "composer-snippets.js", attr: "src", re: /src="\/composer-snippets\.js(?:\?[^"]*)?"/ },
    { name: "composer-pro.css", attr: "href", re: /href="\/composer-pro\.css(?:\?[^"]*)?"/ },
    { name: "composer-pro.js", attr: "src", re: /src="\/composer-pro\.js(?:\?[^"]*)?"/ },
    { name: "modules/queued-messages-tray.css", attr: "href", re: /href="\/modules\/queued-messages-tray\.css(?:\?[^"]*)?"/ },
    { name: "modules/queued-messages-tray.js", attr: "src", re: /src="\/modules\/queued-messages-tray\.js(?:\?[^"]*)?"/ },
    { name: "modules/role-chat-view.css", attr: "href", re: /href="\/modules\/role-chat-view\.css(?:\?[^"]*)?"/ },
    { name: "modules/role-chat-view.js", attr: "src", re: /src="\/modules\/role-chat-view\.js(?:\?[^"]*)?"/ },
    { name: "image-lightbox.css", attr: "href", re: /href="\/image-lightbox\.css(?:\?[^"]*)?"/ },
    { name: "image-lightbox.js", attr: "src", re: /src="\/image-lightbox\.js(?:\?[^"]*)?"/ },
    { name: "modules/chat-inline-media.css", attr: "href", re: /href="\/modules\/chat-inline-media\.css(?:\?[^"]*)?"/ },
    { name: "modules/chat-inline-media.js", attr: "src", re: /src="\/modules\/chat-inline-media\.js(?:\?[^"]*)?"/ },
    { name: "modules/mention-routing-ui.js", attr: "src", re: /src="\/modules\/mention-routing-ui\.js(?:\?[^"]*)?"/ },
    { name: "modules/autoreply-helpers.js", attr: "src", re: /src="\/modules\/autoreply-helpers\.js(?:\?[^"]*)?"/ },
  ];

  const sendCachedStaticAsset = async (req, res, asset, { cacheControl = "no-cache", extraHeaders = null } = {}) => {
    const method = String(req?.method || "GET").toUpperCase();
    const compressible = COMPRESSIBLE_MIME_RE.test(asset.contentType) && asset.raw.length >= STATIC_COMPRESS_MIN_BYTES;
    const baseHeaders = {
      "Content-Type": asset.contentType,
      "Cache-Control": cacheControl,
      ETag: asset.etag,
      ...(compressible ? { Vary: "Accept-Encoding" } : {}),
      ...(extraHeaders && typeof extraHeaders === "object" ? extraHeaders : {}),
    };

    if (matchesIfNoneMatch(req, asset.etag)) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }

    let bodyBuf = asset.raw;
    let contentEncoding = "";
    if (compressible && method !== "HEAD") {
      const enc = negotiateEncoding(req);
      if (enc === "br") {
        if (asset.br === undefined) {
          asset.br = await compressBufferAsync(asset.raw, "br", 2).catch(() => null);
        }
        if (asset.br && asset.br.length < asset.raw.length) {
          bodyBuf = asset.br;
          contentEncoding = "br";
        }
      } else if (enc === "gzip") {
        if (asset.gz === undefined) {
          asset.gz = await compressBufferAsync(asset.raw, "gzip", 4).catch(() => null);
        }
        if (asset.gz && asset.gz.length < asset.raw.length) {
          bodyBuf = asset.gz;
          contentEncoding = "gzip";
        }
      }
    }

    const outHeaders = {
      ...baseHeaders,
      ...(contentEncoding ? { "Content-Encoding": contentEncoding } : {}),
      "Content-Length": bodyBuf.length,
    };
    res.writeHead(200, outHeaders);
    if (method === "HEAD") {
      res.end();
      return;
    }
    res.end(bodyBuf);
  };

  const loadStaticAssetCached = async (filePath, contentType) => {
    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      return null;
    }
    if (stat.isDirectory()) return null;

    const mtimeMs = Number(stat.mtimeMs || 0);
    const size = Number(stat.size || 0);
    const cached = staticAssetCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      return cached;
    }

    const raw = await fs.promises.readFile(filePath);
    const etag = makeWeakEtag(raw.length, mtimeMs);
    const entry = { mtimeMs, size, contentType, etag, raw, gz: undefined, br: undefined };
    if (staticAssetCache.size >= STATIC_CACHE_MAX_ENTRIES) {
      const oldest = staticAssetCache.keys().next().value;
      if (oldest !== undefined) staticAssetCache.delete(oldest);
    }
    staticAssetCache.set(filePath, entry);
    return entry;
  };

  const serveStatic = async (req, res, urlObj) => {
    if (await perfRoutes.tryServeStaticBundleOrIndex(req, res, urlObj)) return;
    let relPath = urlObj.pathname === "/" ? "/index.html" : urlObj.pathname;
    if (relPath.includes("..")) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    const filePath = path.join(uiDir, relPath);
    const ext = path.extname(filePath).toLowerCase();
    const contentType =
      relPath === "/manifest.json"
        ? "application/manifest+json; charset=utf-8"
        : MIME_TYPES[ext] || "application/octet-stream";

    if (relPath === "/index.html") {
      let htmlStat;
      try {
        htmlStat = await fs.promises.stat(filePath);
        if (htmlStat.isDirectory()) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
      } catch {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }

      const assetVers = await Promise.all(
        VERSIONED_UI_ASSETS.map(async (item) => {
          try {
            const st = await fs.promises.stat(path.join(uiDir, item.name));
            return Math.floor(Number(st.mtimeMs || 0));
          } catch {
            return 0;
          }
        }),
      );
      const mtimeKey = `${Math.floor(Number(htmlStat.mtimeMs || 0))}:${htmlStat.size}:${assetVers.join(",")}`;

      if (!indexHtmlCache || indexHtmlCache.mtimeKey !== mtimeKey) {
        let html = await fs.promises.readFile(filePath, "utf8");
        for (let i = 0; i < VERSIONED_UI_ASSETS.length; i++) {
          const ver = assetVers[i];
          if (!ver) continue;
          const item = VERSIONED_UI_ASSETS[i];
          html = html.replace(item.re, `${item.attr}="/${item.name}?v=${ver}"`);
        }
        const raw = Buffer.from(html, "utf8");
        let hash = 2166136261;
        for (let i = 0; i < mtimeKey.length; i++) {
          hash = Math.imul(hash ^ mtimeKey.charCodeAt(i), 16777619) >>> 0;
        }
        const etag = `W/"idx-${raw.length.toString(16)}-${hash.toString(16)}"`;
        indexHtmlCache = { mtimeKey, contentType, etag, raw, gz: undefined, br: undefined };
      }

      await sendCachedStaticAsset(req, res, indexHtmlCache, { cacheControl: "no-cache" });
      return;
    }

    const asset = await loadStaticAssetCached(filePath, contentType);
    if (!asset) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const isServiceWorker = relPath === "/sw.js";
    const verParam = urlObj.searchParams.get("v");
    const isImmutableVersioned =
      !isServiceWorker && Boolean(verParam && verParam === String(Math.floor(asset.mtimeMs)));
    const cacheControl = isServiceWorker
      ? "no-cache"
      : isImmutableVersioned
        ? "private, max-age=31536000, immutable"
        : "no-cache";
    const extraHeaders = isServiceWorker ? { "Service-Worker-Allowed": "/" } : null;
    await sendCachedStaticAsset(req, res, asset, { cacheControl, extraHeaders });
  };

  const handleAuthRoute = async (req, res, urlObj, auth, reqOpts = {}) => {
    const method = String(req.method || "GET").toUpperCase();
    const pathname = urlObj.pathname;
    const forceAuth = Boolean(reqOpts.forceAuth);
    const trustProxyClientIp = Boolean(reqOpts.trustProxyClientIp);
    const secure = isSecureRequest(req, { trustProxyClientIp });

    if ((method === "GET" || method === "HEAD") && pathname === "/login") {
      if ((auth.method === "cookie" || auth.method === "bearer") && !urlObj.searchParams.get("error")) {
        const dest = sanitizeRedirectNext(urlObj.searchParams.get("next"));
        res.writeHead(302, {
          Location: dest,
          "Cache-Control": "no-store",
        });
        res.end();
        return true;
      }
      const loginPath = path.join(uiDir, "login.html");
      const loginAsset = await loadStaticAssetCached(loginPath, "text/html; charset=utf-8");
      if (loginAsset) {
        await sendCachedStaticAsset(req, res, loginAsset, { cacheControl: "no-cache" });
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        method === "HEAD"
          ? ""
          : "<!doctype html><html><head><meta charset='utf-8'><title>Login</title></head><body><h1>Agent Workbench Login</h1></body></html>",
      );
      return true;
    }

    if (method === "GET" && pathname === "/auth/status") {
      const authRequired = remoteAuth.isAuthRequired({ forceAuth });
      const authenticated = !authRequired || auth.authenticated;
      sendJson(res, 200, {
        ok: true,
        enabled: Boolean(rawConfig.remoteAccess?.enabled),
        authRequired,
        authenticated,
        isLoopback: auth.isLoopback,
        hasPassword: remoteAuth.hasPassword(),
        sessionId: auth.session?.id || null,
      });
      return true;
    }

    if (method === "POST" && pathname === "/auth/login") {
      const ip = getClientIp(req, { trustProxyClientIp });
      const rl = remoteAuth.checkRateLimit(ip);
      if (!rl.allowed) {
        sendJson(
          res,
          429,
          {
            ok: false,
            error: `Too many failed attempts. Please try again in ${rl.retryAfterSec}s.`,
            retryAfterSec: rl.retryAfterSec,
          },
          { "Retry-After": String(rl.retryAfterSec) },
        );
        return true;
      }
      if (!remoteAuth.hasPassword()) {
        sendJson(res, 400, { ok: false, error: "Remote password is not configured" });
        return true;
      }
      const body = await readJsonBody(req);
      const password = typeof body?.password === "string" ? body.password : "";
      if (!(await remoteAuth.verifyPasswordAsync(password))) {
        remoteAuth.recordAuthFailure(ip);
        sendJson(res, 401, { ok: false, error: "Invalid password" });
        return true;
      }
      remoteAuth.clearAuthFailures(ip);
      const created = remoteAuth.createSession({
        ip,
        userAgent: req.headers["user-agent"] || "",
      });
      const cookie = buildSessionCookie(created.token, { ttlSec: created.ttlSec, secure });
      sendJson(
        res,
        200,
        {
          ok: true,
          session: {
            id: created.session.id,
            createdAt: created.session.createdAt,
            expiresAt: created.session.expiresAt,
          },
        },
        { "Set-Cookie": cookie },
      );
      return true;
    }

    if (method === "POST" && pathname === "/auth/logout") {
      if (auth.method === "cookie" && !auth.isLoopback) {
        const csrf = validateCsrf(req, { trustProxyClientIp });
        if (!csrf.ok) {
          sendJson(res, 403, { ok: false, error: "CSRF validation failed", code: "CSRF_FAILED" });
          return true;
        }
      }
      const revoked = remoteAuth.revokeRequestSession(req);
      if (revoked.revoked && revoked.sessionId) {
        closeRevokedSseClients(revoked.sessionId);
        browserStreamWsServer?.closeRevokedSessions?.(revoked.sessionId);
      }
      const clearCookie = buildClearSessionCookie({ secure });
      sendJson(res, 200, { ok: true }, { "Set-Cookie": clearCookie });
      return true;
    }

    if (method === "GET" && pathname === "/auth/pair") {
      const ip = getClientIp(req, { trustProxyClientIp });
      const rl = remoteAuth.checkRateLimit(ip);
      if (!rl.allowed) {
        sendJson(
          res,
          429,
          {
            ok: false,
            error: `Too many failed attempts. Please try again in ${rl.retryAfterSec}s.`,
            retryAfterSec: rl.retryAfterSec,
          },
          { "Retry-After": String(rl.retryAfterSec) },
        );
        return true;
      }
      const ticket = urlObj.searchParams.get("t") || "";
      const valid = remoteAuth.consumePairTicket(ticket);
      if (!valid) {
        remoteAuth.recordAuthFailure(ip);
        res.writeHead(302, {
          Location: "/login?error=pair_expired",
          "Cache-Control": "no-store",
        });
        res.end();
        return true;
      }
      remoteAuth.clearAuthFailures(ip);
      const created = remoteAuth.createSession({
        ip,
        userAgent: req.headers["user-agent"] || "",
      });
      const cookie = buildSessionCookie(created.token, { ttlSec: created.ttlSec, secure });
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": cookie,
        "Cache-Control": "no-store",
      });
      res.end();
      return true;
    }

    return false;
  };

  const handleHttpRequest = async (req, res, reqOpts = {}) => {
    try {
      res._req = req;
      const forceAuth = Boolean(reqOpts.forceAuth);
      const trustProxyClientIp = Boolean(reqOpts.trustProxyClientIp);
      const proto = isSecureRequest(req, { trustProxyClientIp }) ? "https" : "http";
      const urlObj = new URL(req.url || "/", `${proto}://${req.headers.host || `${host}:${actualListeningPort}`}`);
      const method = String(req.method || "GET").toUpperCase();
      const pathname = urlObj.pathname;

      const auth = remoteAuth.authenticateRequest(req, { forceAuth });
      req._remoteAuth = auth;
      req._remoteReqOpts = { forceAuth, trustProxyClientIp };

      if (await handleAuthRoute(req, res, urlObj, auth, { forceAuth, trustProxyClientIp })) {
        return;
      }

      if (remoteAuth.isAuthRequired({ forceAuth }) && !isPublicAuthPath(method, pathname)) {
        if (!auth.authenticated) {
          if (pathname.startsWith("/api/")) {
            return sendJson(res, 401, { ok: false, error: "Unauthorized", code: "AUTH_REQUIRED" });
          }
          if (isNavigationRequest(req, pathname)) {
            const safeNext = sanitizeRedirectNext(`${pathname}${urlObj.search || ""}`);
            res.writeHead(302, {
              Location: `/login?next=${encodeURIComponent(safeNext)}`,
              "Cache-Control": "no-store",
            });
            res.end();
            return;
          }
          return sendJson(res, 401, { ok: false, error: "Unauthorized", code: "AUTH_REQUIRED" });
        }

        if (auth.method === "cookie" && !auth.isLoopback) {
          const csrf = validateCsrf(req, { trustProxyClientIp });
          if (!csrf.ok) {
            return sendJson(res, 403, { ok: false, error: "CSRF validation failed", code: "CSRF_FAILED" });
          }
        }
      }

      if (pathname.startsWith("/api/")) {
        await handleApi(req, res, urlObj);
      } else {
        await serveStatic(req, res, urlObj);
      }
    } catch (err) {
      logger.error(`[admin] HTTP error: ${err.message}`);
      if (!res.headersSent) {
        const status =
          Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
        const payload = { ok: false, error: err.message };
        if (typeof err?.code === "string" && err.code) payload.code = err.code;
        if (err?.isDirectory === true) payload.isDirectory = true;
        sendJson(res, status, payload);
      }
    }
  };

  const authenticateWsUpgrade = (req, _urlObj, reqOpts = {}) => {
    const forceAuth = Boolean(reqOpts.forceAuth);
    const trustProxyClientIp = Boolean(reqOpts.trustProxyClientIp);
    const auth = remoteAuth.authenticateRequest(req, { forceAuth });
    if (remoteAuth.isAuthRequired({ forceAuth })) {
      if (!auth.authenticated) {
        return { ok: false, statusCode: 401, error: "Unauthorized" };
      }
      if (auth.method === "cookie" && !auth.isLoopback) {
        const csrf = validateCsrf(
          { method: "POST", headers: req.headers, socket: req.socket },
          { trustProxyClientIp },
        );
        if (!csrf.ok) {
          return { ok: false, statusCode: 403, error: "CSRF validation failed" };
        }
      }
    }
    return { ok: true, auth };
  };

  const validateWsChat = (chatId) => {
    const chat = collabChats.getRawChat(chatId);
    if (!chat) {
      const err = new Error(`Chat not found: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    return chat;
  };

  const terminalWsServer = createTerminalWsServer({
    terminalManager,
    logger,
    authenticateUpgrade: authenticateWsUpgrade,
    validateChat: validateWsChat,
  });

  browserStreamWsServer = createBrowserStreamWsServer({
    logger,
    authenticateNativeUpgrade: (req, _urlObj, reqOpts = {}) => {
      const forceAuth = Boolean(reqOpts.forceAuth);
      if (forceAuth || !isTrustedLocalRequest(req, { allowLoopbackBypass: true, forceAuth })) {
        return {
          ok: false,
          statusCode: 403,
          error: "Forbidden: native browser stream requires trusted local loopback connection",
        };
      }
      return { ok: true };
    },
    authenticateViewerUpgrade: authenticateWsUpgrade,
    validateChat: validateWsChat,
    onStateChange: () => {
      lockedUseManager.handleNativeConnectionChange();
      emitStatusNow();
    },
    onLockedUseStateChange: () => {
      lockedUseManager.handleNativeStateUpdate();
    },
    onViewerChange: (ev) => {
      syncRemoteBrowserStreamLease(ev).catch(() => {});
    },
    ...(options.browserStreamOptions || {}),
  });
  lockedUseManager.setWsServer(browserStreamWsServer);

  const attachWsServers = (httpServer, reqOpts = {}) => {
    if (!httpServer || typeof httpServer.on !== "function") return () => {};
    const onUpgrade = (req, socket, head) => {
      ensureSocketErrorGuard(socket);
      Promise.resolve()
        .then(async () => {
          if (await terminalWsServer.handleUpgrade(req, socket, head, reqOpts)) return true;
          if (await browserStreamWsServer.handleNativeUpgrade(req, socket, head, reqOpts)) return true;
          if (await browserStreamWsServer.handleViewerUpgrade(req, socket, head, reqOpts)) return true;
          return false;
        })
        .then((handled) => {
          if (!handled && !socket.destroyed) {
            writeHttpRejection(socket, 404, "Not Found", {}, "WebSocket endpoint not found");
          }
        })
        .catch((err) => {
          logger?.error?.(`[ws] upgrade error: ${err?.message || err}`);
          if (!socket.destroyed) {
            writeHttpRejection(socket, 500, "Internal Server Error");
          }
        });
    };
    httpServer.on("upgrade", onUpgrade);
    return () => {
      httpServer.removeListener("upgrade", onUpgrade);
    };
  };

  const server = http.createServer((req, res) => handleHttpRequest(req, res));
  attachWsServers(server);

  // Periodically push fresh pool/status snapshot (e.g. standby readiness) to connected UIs only when changed
  const statusHeartbeat = setInterval(() => {
    emitStatusNow();
  }, 5000);
  statusHeartbeat.unref?.();

  const start = async () => {
    await ensurePluginsInitialized();

    if (options.takeOverStandalone !== false) {
      const stopped = stopStandaloneBridgeIfRunning(rootDir, logger);
      if (stopped) await new Promise((r) => setTimeout(r, 600));
    }

    ensureRemotePasswordOnStartup();

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const actualPort = server.address()?.port ?? port;
    actualListeningPort = actualPort;
    remoteAuth.setActiveListeningHost(host);
    logger.log(
      `[admin] [${profile.mode.toUpperCase()}] control server listening on http://${host}:${actualPort}` +
        ` | codeDir=${codeDir} | dataDir=${rootDir} | config=${configPath} | autoStartBridge=${autoStartBridge}`,
    );

    const syncTunnelListenerImpl = async () => {
      const remoteCfg = normalizeRemoteCfg(rawConfig.remoteAccess);
      const configuredTunnelPort =
        explicitTunnelPort !== undefined ? explicitTunnelPort : remoteCfg.tunnelPort;
      const shouldStartTunnel =
        (remoteCfg.enabled && configuredTunnelPort > 0) ||
        (explicitTunnelPort !== undefined && explicitTunnelPort > 0);
      const bindPort =
        options.tunnelBindPort !== undefined ? Number(options.tunnelBindPort) : configuredTunnelPort;

      if (!shouldStartTunnel) {
        if (tunnelServer) {
          const closingTunnel = tunnelServer;
          const prevPort = actualTunnelPort;
          tunnelServer = null;
          actualTunnelPort = 0;
          try {
            closingTunnel.closeAllConnections?.();
          } catch {}
          await new Promise((resolve) => closingTunnel.close(resolve));
          logger.log(`[admin] force-auth tunnel listener stopped (was 127.0.0.1:${prevPort})`);
        }
        return;
      }

      const alreadyBound =
        Boolean(tunnelServer) &&
        (options.tunnelBindPort !== undefined ? actualTunnelPort > 0 : actualTunnelPort === bindPort);
      if (alreadyBound) {
        return;
      }

      if (tunnelServer) {
        const closingTunnel = tunnelServer;
        tunnelServer = null;
        actualTunnelPort = 0;
        try {
          closingTunnel.closeAllConnections?.();
        } catch {}
        await new Promise((resolve) => closingTunnel.close(resolve));
      }

      try {
        const candidateTunnel = http.createServer((req, res) =>
          handleHttpRequest(req, res, { forceAuth: true, trustProxyClientIp: true }),
        );
        attachWsServers(candidateTunnel, { forceAuth: true, trustProxyClientIp: true });
        await new Promise((resolve, reject) => {
          candidateTunnel.once("error", reject);
          candidateTunnel.listen(bindPort, "127.0.0.1", () => {
            candidateTunnel.removeListener("error", reject);
            resolve();
          });
        });
        tunnelServer = candidateTunnel;
        actualTunnelPort = tunnelServer.address()?.port ?? bindPort;
        logger.log(`[admin] force-auth tunnel listener active on http://127.0.0.1:${actualTunnelPort}`);
      } catch (err) {
        logger.error(`[admin] failed to start force-auth tunnel listener on 127.0.0.1:${bindPort}: ${err.message}`);
      }
    };

    const syncTunnelListener = () => {
      tunnelSyncQueue = tunnelSyncQueue.then(syncTunnelListenerImpl, syncTunnelListenerImpl);
      return tunnelSyncQueue;
    };

    // Expose inside closure by assigning to outer helper
    syncTunnelListenerRef = syncTunnelListener;
    serverStarted = true;

    const startRemoteCfg = normalizeRemoteCfg(rawConfig.remoteAccess);
    await syncTunnelListener();

    const tlsCfg = startRemoteCfg.tls;
    if (tlsCfg.enabled) {
      const resolvedCert = tlsCfg.certPath ? path.resolve(rootDir, tlsCfg.certPath) : "";
      const resolvedKey = tlsCfg.keyPath ? path.resolve(rootDir, tlsCfg.keyPath) : "";
      if (resolvedCert && resolvedKey && fs.existsSync(resolvedCert) && fs.existsSync(resolvedKey)) {
        try {
          const cert = fs.readFileSync(resolvedCert);
          const key = fs.readFileSync(resolvedKey);
          const candidateTls = https.createServer({ cert, key }, (req, res) => handleHttpRequest(req, res));
          attachWsServers(candidateTls);
          await new Promise((resolve, reject) => {
            candidateTls.once("error", reject);
            candidateTls.listen(tlsCfg.port, host, () => {
              candidateTls.removeListener("error", reject);
              resolve();
            });
          });
          tlsServer = candidateTls;
          actualTlsPort = tlsServer.address()?.port ?? tlsCfg.port;
          logger.log(`[admin] TLS listener active on https://${host}:${actualTlsPort}`);
        } catch (err) {
          logger.warn(`[admin] failed to start optional TLS listener: ${err.message}`);
        }
      } else {
        logger.warn(
          `[admin] remoteAccess.tls.enabled=true but certPath/keyPath not found; skipping TLS listener`,
        );
      }
    }

    if (autoStartBridge) {
      await bridge.start();
      refreshChannelSessions().catch(() => {});
    } else {
      titleSyncController.syncIfConnectedAtStartup();
      if (!rawConfig.startPaused) {
        // Auto-start explicitly enabled autonomous channels (e.g. bot/webhook adapters) when not paused
        for (const chDef of pluginHost.getChannels?.() || []) {
          const cfgKey = String(chDef?.configKey || "").trim();
          if (!cfgKey || rawConfig?.[cfgKey]?.enabled !== true) continue;
          const adapter = bridge.getChannel?.(chDef.id);
          if (!adapter || typeof adapter.getSessions === "function") continue;
          if (typeof adapter.start === "function" && !adapter.getStatus?.()?.running) {
            adapter.start().catch((err) => {
              logger.warn(`[admin] auto-start channel "${chDef.id}" failed: ${err?.message || err}`);
            });
          }
        }
      }
    }
    if (autoStartMrPolling || (rawConfig.mrReview?.enabled && autoStartBridge)) {
      codeReviewGateway?.startPolling?.();
    }
    if (typeof lockedUseManager.recoverStaleMarkerIfNeeded === "function") {
      await lockedUseManager
        .recoverStaleMarkerIfNeeded({ reason: "server_startup_stale_marker" })
        .catch((err) => {
          logger.warn(`[admin] startup locked-use stale marker recovery failed: ${err?.message || err}`);
        });
    }
    memoryDistiller.startIdleSweep(() => collabChats.getRawActiveChats());
    collabChats.startAutoRecovery();
    if (!options.disableAutomationAutoStart) {
      automationRunner.start?.();
    }
    if (!options.disableMcpSocket && typeof localMcpSocket?.start === "function") {
      try {
        await localMcpSocket.start();
      } catch (err) {
        logger.warn(`[admin] local MCP socket start skipped: ${err?.message || err}`);
      }
    }
    flushLogsSync();

    return {
      host,
      port: actualPort,
      tunnelPort: actualTunnelPort,
      tlsPort: actualTlsPort,
      runtime: getRuntimeInfo(),
    };
  };

  const stop = async () => {
    serverStarted = false;
    clearInterval(statusHeartbeat);
    clearInterval(ssePingTimer);
    if (statusBroadcastTimer) {
      clearTimeout(statusBroadcastTimer);
      statusBroadcastTimer = null;
    }
    if (inboxBroadcastTimer) {
      clearTimeout(inboxBroadcastTimer);
      inboxBroadcastTimer = null;
    }
    if (typeof automationRunner.destroy === "function") {
      automationRunner.destroy();
    } else {
      automationRunner.stop?.();
    }
    clearRemoteBrowserCmdIdleTimer();
    const luStatus = lockedUseManager.getStatus?.() || {};
    const rawNativeLu = browserStreamWsServer?.getLockedUseState?.();
    const needsShutdownRelock =
      typeof lockedUseManager.needsRelockOnShutdown === "function"
        ? lockedUseManager.needsRelockOnShutdown()
        : Boolean(
            luStatus.lockedUseActive ||
              luStatus.activeLeaseCount > 0 ||
              luStatus.curtainActive ||
              luStatus.state === "unlocking" ||
              luStatus.state === "relocking" ||
              luStatus.persistedMarkerActive ||
              rawNativeLu?.state === "unlocking" ||
              rawNativeLu?.state === "relocking",
          );
    if (needsShutdownRelock) {
      const shutdownTimeoutMs = Math.max(
        100,
        Number(options.lockedUseShutdownRelockTimeoutMs) || 3000,
      );
      const cmdTimeoutMs = Math.max(100, Math.min(2000, shutdownTimeoutMs));
      let shutdownTimer = null;
      try {
        await Promise.race([
          lockedUseManager
            .forceRelock("server_shutdown", { timeoutMs: cmdTimeoutMs })
            .catch((err) => {
              logger?.warn?.(`[admin] shutdown forceRelock failed: ${err?.message || err}`);
            }),
          new Promise((resolve) => {
            shutdownTimer = setTimeout(resolve, shutdownTimeoutMs);
            shutdownTimer.unref?.();
          }),
        ]);
      } finally {
        if (shutdownTimer) clearTimeout(shutdownTimer);
      }
    }
    lockedUseManager.dispose();
    terminalWsServer.closeAll?.();
    browserStreamWsServer?.closeAll?.();
    unsubTerminalEvents?.();
    terminalManager.closeAll?.();
    permissionGuard.dispose?.();
    quotaCollector?.stop?.();
    try { await standardHooks?.close?.(); } catch (err) { logger.warn(`[admin] standardHooks close failed: ${err?.message || err}`); }
    try { await localMcpSocket?.close?.(); } catch (err) { logger.warn(`[admin] localMcpSocket close failed: ${err?.message || err}`); }
    memoryDistiller.stop();
    codeReviewGateway?.stop?.();
    browserQrExtractor?.close?.();
    browserWatcher?.close?.();
    browserBridge.close();
    await collabChats.stop();
    asyncCheckpointScheduler.dispose();
    collabChats?.chatStore?.flushSync?.();
    try { usageLedger?.flushSync?.(); } catch {}
    try { deliveryJournal?.flushSync?.(); } catch {}
    memoryStore?.flush?.();
    await resourceManager.stopAll();
    sseDeltaBus.dispose();
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    for (const res of nativeBrowserClients) {
      try { res.end(); } catch {}
    }
    nativeBrowserClients.clear();
    await bridge.stop({ stopAllChannels: true });
    if (sessionPoolManager && typeof sessionPoolManager.shutdown === "function") {
      try {
        await sessionPoolManager.shutdown();
      } catch {}
    }
    await pluginHost.unloadAll?.();
    remoteAuth.flush();
    flushLogsSync();
    if (tunnelServer) {
      const closingTunnel = tunnelServer;
      tunnelServer = null;
      actualTunnelPort = 0;
      await new Promise((resolve) => closingTunnel.close(resolve));
    }
    if (tlsServer) {
      const closingTls = tlsServer;
      tlsServer = null;
      actualTlsPort = null;
      await new Promise((resolve) => closingTls.close(resolve));
    }
    await new Promise((resolve) => server.close(resolve));
  };

  return {
    server,
    pluginHost,
    remoteAuth,
    bridge,
    get codeReviewGateway() {
      return codeReviewGateway;
    },
    get mrGateway() {
      return codeReviewGateway;
    },
    worktreeManager,
    resourceManager,
    browserBridge,
    browserWatcher,
    browserQrExtractor,
    collabChats,
    memoryStore,
    memoryDistiller,
    voiceRefiner,
    workspaceStore,
    permissionGuard,
    checkpointManager,
    sseDeltaBus,
    perfMetrics,
    asyncCheckpointScheduler,
    sessionPoolManager,
    terminalManager,
    terminalWsServer,
    browserStreamWsServer,
    lockedUseManager,
    webPushManager,
    automationStore,
    automationRunner,
    extensionsManager,
    inboxAggregator,
    usageLedger,
    quotaCollector,
    standardHooks,
    deliveryJournal,
    cursorChangeLog,
    perfRoutes,
    localMcpSocket,
    profile,
    getRuntimeInfo,
    ensurePluginsInitialized,
    notifyDesktop,
    start,
    stop,
    logger,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const argv = process.argv.slice(2);
  let mode;
  let dev = false;
  let port;
  let host;
  let tunnelPort;
  let dataDir;
  let configPath;
  let autoStartBridge;
  let disableLocalPlugins;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      console.log(`agent-workbench admin-server

用法:
  node src/admin-server.mjs [options]

选项:
  --dev                     以开发版模式启动（默认端口 ${DEV_ADMIN_PORT}，数据目录 .dev-runtime/，不自动启动通道桥接）
  --mode <release|dev>      显式指定运行模式（也可通过 WORKBENCH_ENV 指定）
  -p, --port <port>         监听端口（release 默认 ${RELEASE_ADMIN_PORT}，dev 默认 ${DEV_ADMIN_PORT}）
  --host <host>             监听地址（默认 ${DEFAULT_ADMIN_HOST}）
  --tunnel-port <port>      强制鉴权反向隧道监听端口（仅绑定 127.0.0.1，0=关闭）
  --data-dir <dir>          运行时数据根目录（存放 config.json 与 state/）
  -c, --config <file>       显式指定配置文件路径
  --no-autostart            启动时不自动启动外部通道桥接服务
  --autostart-bridge        启动时强制自动启动外部通道桥接服务
  --disable-local-plugins   禁用 local-plugins 与用户私有插件目录（纯开源模式）
  -h, --help                显示帮助
`);
      process.exit(0);
    } else if (arg === "--dev") dev = true;
    else if (arg === "--mode" && argv[i + 1]) mode = argv[++i];
    else if ((arg === "--port" || arg === "-p") && argv[i + 1]) port = Number(argv[++i]);
    else if (arg === "--host" && argv[i + 1]) host = argv[++i];
    else if (arg === "--tunnel-port" && argv[i + 1]) tunnelPort = Number(argv[++i]);
    else if (arg === "--data-dir" && argv[i + 1]) dataDir = path.resolve(argv[++i]);
    else if ((arg === "--config" || arg === "-c") && argv[i + 1]) configPath = path.resolve(argv[++i]);
    else if (arg === "--no-autostart") autoStartBridge = false;
    else if (arg === "--autostart-bridge") autoStartBridge = true;
    else if (arg === "--disable-local-plugins") disableLocalPlugins = true;
  }

  const admin = createAdminServer({
    mode,
    dev,
    host,
    port,
    tunnelPort,
    dataDir,
    configPath,
    autoStartBridge,
    disableLocalPlugins,
  });
  const pidPath = path.join(admin.profile.dataDir, "state", "admin.pid");

  const removeOwnPidFile = () => {
    try {
      if (fs.existsSync(pidPath)) {
        const current = fs.readFileSync(pidPath, "utf8").trim();
        if (current === String(process.pid)) {
          fs.unlinkSync(pidPath);
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  };

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    admin.logger.log(`[admin] received ${signal}, shutting down...`);
    try {
      await admin.stop();
    } finally {
      removeOwnPidFile();
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  admin
    .start()
    .then(() => {
      fs.mkdirSync(path.dirname(pidPath), { recursive: true });
      fs.writeFileSync(pidPath, String(process.pid) + "\n", "utf8");
    })
    .catch((err) => {
      console.error(`[admin] fatal: ${err.message}`);
      process.exit(1);
    });
}
