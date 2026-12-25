/**
 * Admin server Wave 2 performance routes & helpers:
 *  - UI asset bundler integration (`/bundle/*`, rewritten ESM modules, bundled/unbundled `GET /`)
 *  - Paginated `GET /api/chats/:id` with `(chatId, rev, queryKey)` ETag/304 & Brotli/Gzip cache
 *  - On-demand `GET /api/chats/:id/messages/:msgId/worklog` with ETag/304
 *  - Zero-stringify `broadcastChatUpdated()` & `broadcastChatCreated()` respecting delta SSE invariant
 *  - InboxAggregator single-build mutation helper
 *
 * Pure Node 22 ESM — zero external dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";

import {
  DEFAULT_BROTLI_QUALITY,
  DEFAULT_GZIP_LEVEL,
  NO_CACHE_CONTROL,
  createUiAssetBundler,
  matchesIfNoneMatch,
  negotiateEncoding,
  rewriteIndexHtmlForBundles,
} from "./ui-asset-bundler.mjs";
import { estimateChatBytesFast } from "./chat-payload-projector.mjs";

const gzipAsync = promisify(zlib.gzip);
const brotliCompressAsync = promisify(zlib.brotliCompress);

const API_CACHE_MAX_ENTRIES = 64;
const API_COMPRESS_MIN_BYTES = 1024;

function fnv1aHex(input) {
  const s = String(input ?? "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h.toString(16).padStart(8, "0");
}

function lruSet(map, key, val, maxEntries = API_CACHE_MAX_ENTRIES) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

async function compressPayload(rawBuf, encoding) {
  if (rawBuf.length < API_COMPRESS_MIN_BYTES) return null;
  if (encoding === "br") {
    const buf = await brotliCompressAsync(rawBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: DEFAULT_BROTLI_QUALITY } }).catch(() => null);
    return buf && buf.length < rawBuf.length ? buf : null;
  }
  if (encoding === "gzip") {
    const buf = await gzipAsync(rawBuf, { level: DEFAULT_GZIP_LEVEL }).catch(() => null);
    return buf && buf.length < rawBuf.length ? buf : null;
  }
  return null;
}

async function sendCachedBuffer(req, res, entry, { contentType, cacheControl = NO_CACHE_CONTROL } = {}) {
  const method = String(req?.method || "GET").toUpperCase();
  const compressible = entry.raw.length >= API_COMPRESS_MIN_BYTES;
  const baseHeaders = {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    ETag: entry.etag,
    ...(compressible ? { Vary: "Accept-Encoding" } : {}),
  };
  if (matchesIfNoneMatch(req, entry.etag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return true;
  }
  let bodyBuf = entry.raw;
  let contentEncoding = "";
  if (compressible && method !== "HEAD") {
    const enc = negotiateEncoding(req);
    if (enc === "br") {
      if (entry.br === undefined) entry.br = await compressPayload(entry.raw, "br");
      if (entry.br) { bodyBuf = entry.br; contentEncoding = "br"; }
    } else if (enc === "gzip") {
      if (entry.gz === undefined) entry.gz = await compressPayload(entry.raw, "gzip");
      if (entry.gz) { bodyBuf = entry.gz; contentEncoding = "gzip"; }
    }
  }
  res.writeHead(200, {
    ...baseHeaders,
    ...(contentEncoding ? { "Content-Encoding": contentEncoding } : {}),
    "Content-Length": bodyBuf.length,
  });
  res.end(method === "HEAD" ? undefined : bodyBuf);
  return true;
}

function parseBoolParam(val) {
  if (val === null || val === undefined || val === "") return null;
  const low = String(val).trim().toLowerCase();
  if (low === "1" || low === "true") return true;
  if (low === "0" || low === "false") return false;
  return null;
}

export function parseChatGetQuery(urlObj) {
  const sp = urlObj?.searchParams;
  if (!sp) return { paged: false, opts: null, queryKey: "full" };
  const tailRaw = sp.get("tail") ?? sp.get("tailLimit");
  const beforeId = String(sp.get("beforeId") || "").trim();
  const beforeIndexRaw = sp.get("beforeIndex");
  const includeWorkLog = parseBoolParam(sp.get("includeWorkLog"));

  const hasTail = tailRaw !== null && tailRaw !== "" && Number.isFinite(Number(tailRaw));
  const hasBeforeIndex = beforeIndexRaw !== null && beforeIndexRaw !== "" && Number.isFinite(Number(beforeIndexRaw));
  const hasAny = hasTail || Boolean(beforeId) || hasBeforeIndex || includeWorkLog !== null;
  if (!hasAny) return { paged: false, opts: null, queryKey: "full" };

  const opts = {
    ...(hasTail ? { tailLimit: Math.max(0, Math.floor(Number(tailRaw))) } : {}),
    ...(beforeId ? { beforeId } : {}),
    ...(hasBeforeIndex ? { beforeIndex: Math.max(0, Math.floor(Number(beforeIndexRaw))) } : {}),
    includeWorkLog: includeWorkLog !== null ? includeWorkLog : false,
  };
  const queryKey = `t=${opts.tailLimit ?? ""}&b=${opts.beforeId ?? ""}&bi=${opts.beforeIndex ?? ""}&wl=${opts.includeWorkLog ? 1 : 0}`;
  return { paged: true, opts, queryKey };
}

export function createAdminPerfRoutes({
  uiDir,
  mode = "release",
  collabChats,
  sseDeltaBus,
  sseClients,
  getChatsRev,
  recordSyncChange,
  broadcastSse,
  toChatSummaryForDelta,
  stripChatMetaForDelta,
  sendJson,
  nowFn = () => Date.now(),
} = {}) {
  const assetBundler = createUiAssetBundler({ uiDir, mode, nowFn });
  const chatRespCache = new Map(); // `${chatId}\0${queryKey}` -> { rev, etag, raw, br, gz }
  const workLogRespCache = new Map(); // `${chatId}\0${msgId}` -> { rev, etag, raw, br, gz }
  let indexHtmlCache = { rawHtml: "", expiresAt: 0, bundled: null, unbundled: null };

  async function tryServeStaticBundleOrIndex(req, res, urlObj) {
    const pathname = String(urlObj?.pathname || "");
    if (pathname === "/" || pathname === "/index.html") {
      const unbundled = parseBoolParam(urlObj.searchParams.get("unbundled")) === true;
      const slot = unbundled ? "unbundled" : "bundled";
      const manifest = await assetBundler.getManifest();
      const now = nowFn();
      const cacheKey = `${slot}:${manifest.core.css.version}:${manifest.core.js.version}:${manifest.bootstrap.version}:${manifest.lazyLoader.version}`;
      if (indexHtmlCache[slot]?.key !== cacheKey || now >= indexHtmlCache.expiresAt) {
        if (!indexHtmlCache.rawHtml || now >= indexHtmlCache.expiresAt) {
          try {
            indexHtmlCache.rawHtml = await fs.promises.readFile(path.join(uiDir, "index.html"), "utf8");
            indexHtmlCache.expiresAt = now + assetBundler.ttlMs;
          } catch {
            res.writeHead(404);
            res.end("Not Found");
            return true;
          }
        }
        const rewritten = rewriteIndexHtmlForBundles(indexHtmlCache.rawHtml, manifest, { unbundled });
        const raw = Buffer.from(rewritten, "utf8");
        const etag = `W/"idx-${unbundled ? "u" : "b"}-${raw.length.toString(16)}-${fnv1aHex(cacheKey)}"`;
        indexHtmlCache[slot] = { key: cacheKey, etag, raw, br: undefined, gz: undefined };
      }
      return sendCachedBuffer(req, res, indexHtmlCache[slot], { contentType: "text/html; charset=utf-8", cacheControl: NO_CACHE_CONTROL });
    }
    return assetBundler.serveBundleRequest(req, res, urlObj);
  }

  async function handleGetChatSingle(req, res, urlObj, chatId) {
    const { paged, opts, queryKey } = parseChatGetQuery(urlObj);
    const rev = Number(getChatsRev?.() ?? 0);
    const cacheKey = `${chatId}\0${queryKey}`;
    const cached = chatRespCache.get(cacheKey);
    if (cached && cached.rev === rev) {
      if (!paged) sseDeltaBus?.setChatFullSizeEstimate?.(chatId, cached.raw.length);
      return sendCachedBuffer(req, res, cached, { contentType: "application/json; charset=utf-8", cacheControl: NO_CACHE_CONTROL });
    }

    const chat = paged ? collabChats.getChat(chatId, opts) : collabChats.getChat(chatId);
    if (!chat) return sendJson(res, 404, { ok: false, error: `Chat not found: ${chatId}` });
    const raw = Buffer.from(JSON.stringify({ ok: true, chat }), "utf8");
    const etag = `W/"chat-${rev.toString(16)}-${raw.length.toString(16)}-${fnv1aHex(cacheKey)}"`;
    const entry = { rev, etag, raw, br: undefined, gz: undefined };
    lruSet(chatRespCache, cacheKey, entry);

    if (!paged) {
      sseDeltaBus?.setChatFullSizeEstimate?.(chatId, raw.length);
    }
    return sendCachedBuffer(req, res, entry, { contentType: "application/json; charset=utf-8", cacheControl: NO_CACHE_CONTROL });
  }

  async function handleGetMessageWorkLog(req, res, chatId, msgId) {
    if (typeof collabChats.getMessageWorkLog !== "function") {
      return sendJson(res, 404, { ok: false, error: "WorkLog endpoint unavailable" });
    }
    const rev = Number(getChatsRev?.() ?? 0);
    const cacheKey = `${chatId}\0${msgId}`;
    const cached = workLogRespCache.get(cacheKey);
    if (cached && cached.rev === rev) {
      return sendCachedBuffer(req, res, cached, { contentType: "application/json; charset=utf-8", cacheControl: NO_CACHE_CONTROL });
    }
    const payload = collabChats.getMessageWorkLog(chatId, msgId);
    if (!payload) return sendJson(res, 404, { ok: false, error: `Message not found: ${msgId}` });
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const etag = `W/"wl-${rev.toString(16)}-${raw.length.toString(16)}-${fnv1aHex(cacheKey)}"`;
    const entry = { rev, etag, raw, br: undefined, gz: undefined };
    lruSet(workLogRespCache, cacheKey, entry);
    return sendCachedBuffer(req, res, entry, { contentType: "application/json; charset=utf-8", cacheControl: NO_CACHE_CONTROL });
  }

  function broadcastChatCreated(chat, explicitSummary = null) {
    if (!chat || typeof chat !== "object") return;
    const chatId = String(chat.id || "").trim();
    recordSyncChange?.("chat_created", { chatId, updatedAt: chat.updatedAt || nowFn() });
    const busStats = sseDeltaBus.getStats();
    if (busStats.clientCount === 0) {
      if (sseClients.size > 0) broadcastSse("chat_updated", { chat });
      return;
    }
    if (chatId) {
      sseDeltaBus.setChatFullSizeEstimate(chatId, estimateChatBytesFast(chat));
    }
    if (busStats.legacyClientCount > 0) {
      sseDeltaBus.emitLegacyFullChat(chat, { forceAll: false });
    }
    if (busStats.deltaClientCount > 0) {
      const summary = toChatSummaryForDelta(chat, explicitSummary);
      if (summary) {
        const frame = `event: chat_created\ndata: ${JSON.stringify({ chat: summary })}\n\n`;
        sseDeltaBus.writeRawToAll(frame, { droppable: false, isLegacy: false, trackBytes: true, filter: (c) => c.supportsDelta });
      }
    }
  }

  function broadcastChatUpdated(chatOrEvent, { legacyOnly = false, metaOnly = false, timelineChanged = false } = {}) {
    if (!chatOrEvent || typeof chatOrEvent !== "object") return;
    const isLazyEv = Boolean(chatOrEvent.chatId && Object.getOwnPropertyDescriptor(chatOrEvent, "chat")?.get);
    const chatId = String(isLazyEv ? chatOrEvent.chatId : chatOrEvent.id || "").trim();
    const estimatedBytes = Number(isLazyEv ? chatOrEvent.estimatedBytes || 0 : 0);
    recordSyncChange?.("chat_updated", { chatId, updatedAt: (!isLazyEv && chatOrEvent.updatedAt) || nowFn(), metaOnly: Boolean(metaOnly) });

    const busStats = sseDeltaBus.getStats();
    if (busStats.clientCount === 0) {
      if (sseClients.size > 0) {
        const chatObj = isLazyEv ? chatOrEvent.chat : chatOrEvent;
        broadcastSse("chat_updated", { chat: chatObj });
      }
      return;
    }
    if (legacyOnly) {
      if (busStats.legacyClientCount > 0) {
        const chatObj = isLazyEv ? chatOrEvent.chat : chatOrEvent;
        sseDeltaBus.emitLegacyFullChat(chatObj, { forceAll: false });
      } else if (chatId) {
        const bytes = estimatedBytes > 0 ? estimatedBytes : estimateChatBytesFast(isLazyEv ? null : chatOrEvent);
        if (bytes > 0) sseDeltaBus.setChatFullSizeEstimate(chatId, bytes);
      }
      return;
    }
    if (metaOnly) {
      if (busStats.legacyClientCount > 0) {
        const chatObj = isLazyEv ? chatOrEvent.chat : chatOrEvent;
        sseDeltaBus.emitLegacyFullChat(chatObj, { forceAll: false });
      } else if (chatId) {
        const bytes = estimatedBytes > 0 ? estimatedBytes : estimateChatBytesFast(isLazyEv ? null : chatOrEvent);
        if (bytes > 0) sseDeltaBus.setChatFullSizeEstimate(chatId, bytes);
      }
      if (busStats.deltaClientCount > 0 && chatId) {
        const chatObj = isLazyEv ? chatOrEvent.chat : chatOrEvent;
        const patch = stripChatMetaForDelta(chatObj);
        if (patch && Object.keys(patch).length > 0) {
          sseDeltaBus.emitChatMetaDelta({ chatId, patch, updatedAt: chatObj.updatedAt });
        }
      }
      return;
    }
    const chatObj = isLazyEv ? chatOrEvent.chat : chatOrEvent;
    sseDeltaBus.emitLegacyFullChat(chatObj, {
      forceAll: false,
      includeFocusedDelta: true,
      notifyUnfocusedResync: Boolean(timelineChanged),
    });
  }

  function invalidateChatCaches(chatId) {
    if (!chatId) return;
    const prefix = `${chatId}\0`;
    for (const k of Array.from(chatRespCache.keys())) {
      if (k.startsWith(prefix)) chatRespCache.delete(k);
    }
    for (const k of Array.from(workLogRespCache.keys())) {
      if (k.startsWith(prefix)) workLogRespCache.delete(k);
    }
  }

  return {
    assetBundler,
    tryServeStaticBundleOrIndex,
    handleGetChatSingle,
    handleGetMessageWorkLog,
    broadcastChatCreated,
    broadcastChatUpdated,
    invalidateChatCaches,
    getStats: () => ({
      bundler: assetBundler.getStats(),
      chatRespCacheSize: chatRespCache.size,
      workLogRespCacheSize: workLogRespCache.size,
    }),
  };
}
