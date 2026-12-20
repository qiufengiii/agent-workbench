/**
 * Zero-dependency RFC 6455 WebSocket relay for remote viewing and controlling
 * the Mac native WKWebView (with Soft-Lock privacy curtain coordination).
 *
 * Routes:
 *   - /ws/native-browser/stream              (Mac native host -> Server, loopback-only)
 *   - /ws/chats/:chatId/browser-stream       (Mobile/Web viewer <-> Server, authenticated)
 *
 * Binary frame wire format (Mac -> Server -> Viewer, memory-only, zero disk I/O):
 *   [4B UInt32BE metaLen][UTF-8 JSON meta][raw JPEG bytes]
 */
import crypto from "node:crypto";
import { isTrustedLocalRequest } from "./remote-auth.mjs";
import {
  DEFAULT_MAX_SOCKET_BACKLOG_BYTES,
  DEFAULT_PING_INTERVAL_MS,
  WS_OPCODES,
  WsConnection,
  ensureSocketErrorGuard,
  validateUpgradeHeaders,
  writeHttpRejection,
  writeUpgradeHandshake,
} from "./ws-codec.mjs";

export const NATIVE_BROWSER_STREAM_PATH = "/ws/native-browser/stream";
const VIEWER_BROWSER_STREAM_ROUTE_RE = /^\/ws\/chats\/([^/]+)\/browser-stream$/;

export const BROWSER_STREAM_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MiB single JPEG frame
export const BROWSER_STREAM_MAX_MESSAGE_BYTES = 4 * 1024 * 1024; // 4 MiB reassembled message
export const BROWSER_STREAM_MAX_VIEWER_BACKLOG_BYTES = 2 * 1024 * 1024; // 2 MiB Drop-Oldest threshold
export const BROWSER_STREAM_DEFAULT_IDLE_TIMEOUT_MS = 300_000; // 5 minutes
export const BROWSER_STREAM_DEFAULT_AUTO_START_DELAY_MS = 300; // 300ms fallback if viewer omits explicit start

export const BROWSER_STREAM_CLOSE_CODES = Object.freeze({
  PREEMPTED: 4001,
  IDLE_TIMEOUT: 4002,
  DISCONNECTED_BY_HOST: 4003,
  SESSION_REVOKED: 4004,
});

const MAX_BINARY_META_BYTES = 64 * 1024;
const MAX_INSERT_TEXT_LENGTH = 4096;
const MAX_TAB_ID_LENGTH = 256;
const MAX_NAV_URL_LENGTH = 8192;
const MAX_SCROLL_DELTA = 4000;
const MAX_AUTO_LOCK_MINUTES = 1440;

const ALLOWED_TARGETS = new Set(["foreground", "background"]);
const ALLOWED_INPUT_MODES = new Set(["appkit", "cgevent"]);
const ALLOWED_NAV_ACTIONS = new Set(["back", "forward", "reload", "goto"]);
const ALLOWED_SOFT_LOCK_ACTIONS = new Set(["enter", "exit", "lock_mac"]);
const ALLOWED_SOFT_LOCK_STYLES = new Set(["black", "wallpaper"]);
const ALLOWED_KEY_MODIFIERS = new Set(["meta", "ctrl", "alt", "shift"]);
const ALLOWED_NAMED_KEYS = new Set([
  "Enter",
  "Backspace",
  "Delete",
  "Tab",
  "Escape",
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);
const ALLOWED_SINGLE_CHAR_KEY_RE = /^[a-zA-Z0-9 \-=+[\]/.]$/;

const ACTIVE_VIEWER_MESSAGE_TYPES = new Set([
  "tap",
  "scroll",
  "insert_text",
  "key",
  "nav",
  "start",
  "resume",
]);

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

function normalizeTarget(raw, fallback = "foreground") {
  const val = String(raw || "").trim().toLowerCase();
  return ALLOWED_TARGETS.has(val) ? val : fallback;
}

function normalizeTabId(raw, fallback = null) {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_TAB_ID_LENGTH);
}

function normalizeInputMode(raw, fallback = "appkit") {
  const val = String(raw || "").trim().toLowerCase();
  return ALLOWED_INPUT_MODES.has(val) ? val : fallback;
}

function createDefaultNativeDisplayState(now = Date.now()) {
  return {
    screenLocked: false,
    displayAsleep: false,
    softLockActive: false,
    softLockStyle: "black",
    accessibilityGranted: false,
    windowMinimized: false,
    updatedAt: now,
  };
}

function mergeNativeDisplayState(current, incoming, now = Date.now()) {
  const base = current ? { ...current } : createDefaultNativeDisplayState(now);
  if (!incoming || typeof incoming !== "object") return { state: base, changed: !current };
  const src =
    incoming.displayState && typeof incoming.displayState === "object" && !Array.isArray(incoming.displayState)
      ? { ...incoming, ...incoming.displayState }
      : incoming;

  let changed = !current;
  const next = { ...base };

  for (const field of [
    "screenLocked",
    "displayAsleep",
    "softLockActive",
    "accessibilityGranted",
    "windowMinimized",
  ]) {
    if (src[field] !== undefined) {
      const nextVal = Boolean(src[field]);
      if (next[field] !== nextVal) changed = true;
      next[field] = nextVal;
    }
  }

  if (src.softLockStyle !== undefined && src.softLockStyle !== null && src.softLockStyle !== "") {
    const style = String(src.softLockStyle).trim().toLowerCase();
    if (ALLOWED_SOFT_LOCK_STYLES.has(style) && next.softLockStyle !== style) {
      next.softLockStyle = style;
      changed = true;
    }
  }

  const incomingTs = Number(src.updatedAt);
  next.updatedAt = Number.isFinite(incomingTs) && incomingTs > 0 ? incomingTs : now;
  return { state: next, changed };
}

function hasAnyDisplayStateField(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.displayState && typeof msg.displayState === "object") return true;
  return (
    msg.screenLocked !== undefined ||
    msg.displayAsleep !== undefined ||
    msg.softLockActive !== undefined ||
    msg.softLockStyle !== undefined ||
    msg.accessibilityGranted !== undefined ||
    msg.windowMinimized !== undefined
  );
}

export function matchNativeBrowserStreamPath(pathname) {
  return String(pathname || "") === NATIVE_BROWSER_STREAM_PATH;
}

export function matchBrowserStreamViewerPath(pathname) {
  const match = String(pathname || "").match(VIEWER_BROWSER_STREAM_ROUTE_RE);
  if (!match) return null;
  try {
    return {
      chatId: decodeURIComponent(match[1]),
    };
  } catch {
    return { invalidEncoding: true };
  }
}

/**
 * Encode a browser-stream binary frame: [4B UInt32BE metaLen][UTF-8 JSON meta][raw JPEG bytes].
 */
export function encodeBrowserStreamBinaryFrame(meta, jpegBytes = Buffer.alloc(0)) {
  const metaBuf = Buffer.from(JSON.stringify(meta || {}), "utf8");
  const jpegBuf = Buffer.isBuffer(jpegBytes) ? jpegBytes : Buffer.from(jpegBytes || []);
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(metaBuf.length, 0);
  return Buffer.concat([lenBuf, metaBuf, jpegBuf], 4 + metaBuf.length + jpegBuf.length);
}

/**
 * Parse header metadata from a browser-stream binary frame without copying JPEG bytes.
 */
export function parseBrowserStreamBinaryFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const metaLen = buf.readUInt32BE(0);
  if (metaLen <= 0 || metaLen > MAX_BINARY_META_BYTES || 4 + metaLen > buf.length) {
    return null;
  }
  let meta;
  try {
    meta = JSON.parse(buf.subarray(4, 4 + metaLen).toString("utf8"));
  } catch {
    return null;
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return null;
  }
  return {
    meta,
    metaLen,
    jpegOffset: 4 + metaLen,
    jpegByteLength: buf.length - (4 + metaLen),
  };
}

/**
 * Validate and normalize a soft-lock control payload (shared by WS and REST).
 */
export function validateSoftLockPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Invalid soft-lock payload" };
  }
  const action = String(raw.action || "").trim().toLowerCase();
  if (!ALLOWED_SOFT_LOCK_ACTIONS.has(action)) {
    return { ok: false, error: "Invalid soft-lock action (expected enter, exit, or lock_mac)" };
  }

  const command = { action };

  if (raw.style !== undefined && raw.style !== null && raw.style !== "") {
    const style = String(raw.style).trim().toLowerCase();
    if (!ALLOWED_SOFT_LOCK_STYLES.has(style)) {
      return { ok: false, error: "Invalid soft-lock style (expected black or wallpaper)" };
    }
    command.style = style;
  }

  if (raw.autoLockMinutes !== undefined && raw.autoLockMinutes !== null && raw.autoLockMinutes !== "") {
    const mins = Number(raw.autoLockMinutes);
    if (!Number.isFinite(mins) || mins < 0) {
      return { ok: false, error: "Invalid autoLockMinutes" };
    }
    command.autoLockMinutes = Math.min(MAX_AUTO_LOCK_MINUTES, mins);
  }

  return { ok: true, command };
}

function validateKeyPayload(msg) {
  const key = typeof msg.key === "string" ? msg.key : "";
  if (!key || (!ALLOWED_NAMED_KEYS.has(key) && !ALLOWED_SINGLE_CHAR_KEY_RE.test(key))) {
    return { ok: false, error: "Unsupported key" };
  }

  const modifiers = [];
  if (msg.modifiers !== undefined) {
    if (!Array.isArray(msg.modifiers)) {
      return { ok: false, error: "Invalid key modifiers" };
    }
    const seen = new Set();
    for (const item of msg.modifiers) {
      const mod = typeof item === "string" ? item.trim().toLowerCase() : "";
      if (!ALLOWED_KEY_MODIFIERS.has(mod)) {
        return { ok: false, error: `Unsupported key modifier: ${String(item)}` };
      }
      if (!seen.has(mod)) {
        seen.add(mod);
        modifiers.push(mod);
      }
    }
  }

  return { ok: true, key, modifiers };
}

function parseRequestUrl(req) {
  const rawUrl = req?.url || "/";
  const hostHeader = req?.headers?.host || "127.0.0.1";
  return new URL(rawUrl, `http://${hostHeader}`);
}

/**
 * Create a zero-dependency WebSocket relay server for Mac native browser streaming
 * and remote control.
 */
export function createBrowserStreamWsServer({
  authenticateNativeUpgrade = null,
  authenticateViewerUpgrade = null,
  validateChat = null,
  onStateChange = null,
  maxPayloadBytes = BROWSER_STREAM_MAX_PAYLOAD_BYTES,
  maxMessageBytes = BROWSER_STREAM_MAX_MESSAGE_BYTES,
  maxViewerBacklogBytes = BROWSER_STREAM_MAX_VIEWER_BACKLOG_BYTES,
  maxSocketBacklogBytes = DEFAULT_MAX_SOCKET_BACKLOG_BYTES,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  idleTimeoutMs = BROWSER_STREAM_DEFAULT_IDLE_TIMEOUT_MS,
  autoStartDelayMs = BROWSER_STREAM_DEFAULT_AUTO_START_DELAY_MS,
  logger = null,
} = {}) {
  let nativeConn = null;
  let activeViewer = null;
  let nativeDisplayState = null;
  let droppedFrames = 0;
  let forwardedFrames = 0;

  const notifyStateChange = () => {
    try {
      onStateChange?.();
    } catch (err) {
      logger?.warn?.(`[browser-stream-ws] onStateChange error: ${err?.message || err}`);
    }
  };

  const isNativeConnected = () => Boolean(nativeConn && !nativeConn.ws.closed);

  const sendToNative = (obj) => {
    if (!isNativeConnected()) return false;
    return nativeConn.ws.sendJson(obj);
  };

  const clearViewerTimers = (viewer) => {
    if (!viewer) return;
    if (viewer.idleTimer) {
      clearTimeout(viewer.idleTimer);
      viewer.idleTimer = null;
    }
    if (viewer.autoStartTimer) {
      clearTimeout(viewer.autoStartTimer);
      viewer.autoStartTimer = null;
    }
  };

  const handleIdleTimeout = (viewer) => {
    if (!viewer || viewer.ws.closed || viewer !== activeViewer) return;
    clearViewerTimers(viewer);
    viewer.ws.sendJson({
      type: "status",
      streamId: viewer.streamId,
      state: "idle_timeout",
      message: "长时间无操作，已自动断开远程画面",
    });
    if (!viewer._stopSent) {
      viewer._stopSent = true;
      sendToNative({ type: "stop", streamId: viewer.streamId });
    }
    activeViewer = null;
    viewer.ws.close(BROWSER_STREAM_CLOSE_CODES.IDLE_TIMEOUT, "Idle timeout");
    notifyStateChange();
  };

  const resetIdleTimer = (viewer) => {
    if (!viewer || viewer.ws.closed) return;
    if (viewer.idleTimer) {
      clearTimeout(viewer.idleTimer);
      viewer.idleTimer = null;
    }
    if (idleTimeoutMs > 0) {
      viewer.idleTimer = setTimeout(() => {
        handleIdleTimeout(viewer);
      }, idleTimeoutMs);
      viewer.idleTimer.unref?.();
    }
  };

  const touchViewerActivity = (viewer) => {
    if (!viewer || viewer.ws.closed) return;
    viewer.lastActivityAt = Date.now();
    resetIdleTimer(viewer);
  };

  const startStreamForViewer = (viewer, rawParams = {}) => {
    if (!viewer || viewer.ws.closed || viewer !== activeViewer) return;
    if (viewer.autoStartTimer) {
      clearTimeout(viewer.autoStartTimer);
      viewer.autoStartTimer = null;
    }

    const target = normalizeTarget(rawParams.target, viewer.target);
    const tabId = rawParams.tabId !== undefined ? normalizeTabId(rawParams.tabId, null) : viewer.tabId;
    const maxWidth = Math.round(clampNumber(rawParams.maxWidth, 360, 1280, 960));
    const quality = clampNumber(rawParams.quality, 0.3, 0.85, 0.65);
    const inputMode = normalizeInputMode(rawParams.inputMode, "appkit");

    viewer.target = target;
    viewer.tabId = tabId;

    if (!isNativeConnected()) {
      viewer.ws.sendJson({
        type: "status",
        streamId: viewer.streamId,
        state: "native_offline",
        message: "Mac 原生客户端未连接，无法投屏原生浏览器",
      });
      return;
    }

    const prev = viewer.activeStartParams;
    const isDuplicateStart =
      Boolean(viewer.started && !viewer.paused && prev) &&
      prev.target === target &&
      prev.tabId === tabId &&
      prev.maxWidth === maxWidth &&
      prev.quality === quality &&
      prev.inputMode === inputMode;
    if (isDuplicateStart) {
      notifyStateChange();
      return;
    }

    viewer.started = true;
    viewer.paused = false;
    viewer.activeStartParams = { target, tabId, maxWidth, quality, inputMode };
    sendToNative({
      type: "start",
      streamId: viewer.streamId,
      chatId: viewer.chatId,
      target,
      tabId,
      maxWidth,
      quality,
      inputMode,
    });
    notifyStateChange();
  };

  const handleNativeBinaryFrame = (payload) => {
    if (!activeViewer || activeViewer.ws.closed) return;
    const parsed = parseBrowserStreamBinaryFrame(payload);
    if (!parsed) return;
    const { meta } = parsed;
    if (typeof meta.streamId !== "string" || meta.streamId !== activeViewer.streamId) {
      return;
    }
    // Drop-Oldest backpressure: drop incoming frame when viewer write queue exceeds 2 MiB
    if (maxViewerBacklogBytes > 0 && activeViewer.ws.getWritableLength() > maxViewerBacklogBytes) {
      droppedFrames += 1;
      activeViewer.droppedFrames += 1;
      return;
    }
    // Forward original binary buffer directly without JPEG re-encoding or disk writes
    if (activeViewer.ws.sendBinary(payload)) {
      forwardedFrames += 1;
    }
  };

  const handleNativeTextMessage = (payload) => {
    let msg;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

    const type = String(msg.type || "").trim();
    if (type === "ping") {
      sendToNative({ type: "pong", ts: Date.now() });
      return;
    }

    if (type === "hello" || type === "display_state") {
      const merged = mergeNativeDisplayState(nativeDisplayState, msg);
      nativeDisplayState = merged.state;
      notifyStateChange();
      if (activeViewer && !activeViewer.ws.closed) {
        activeViewer.ws.sendJson({
          type: "display_state",
          streamId: activeViewer.streamId,
          ...nativeDisplayState,
        });
      }
      return;
    }

    if (type === "status") {
      if (hasAnyDisplayStateField(msg)) {
        const merged = mergeNativeDisplayState(nativeDisplayState, msg);
        nativeDisplayState = merged.state;
        notifyStateChange();
      }
      if (!activeViewer || activeViewer.ws.closed) return;
      if (msg.streamId && msg.streamId !== activeViewer.streamId) return;

      const state = String(msg.state || "").trim();
      const outgoing = {
        type: "status",
        streamId: activeViewer.streamId,
        state,
      };
      if (msg.inputMode !== undefined) outgoing.inputMode = normalizeInputMode(msg.inputMode);
      if (msg.accessibilityGranted !== undefined) outgoing.accessibilityGranted = Boolean(msg.accessibilityGranted);
      if (msg.screenLocked !== undefined) outgoing.screenLocked = Boolean(msg.screenLocked);
      if (msg.displayAsleep !== undefined) outgoing.displayAsleep = Boolean(msg.displayAsleep);
      if (msg.softLockActive !== undefined) outgoing.softLockActive = Boolean(msg.softLockActive);
      if (msg.softLockStyle !== undefined && ALLOWED_SOFT_LOCK_STYLES.has(String(msg.softLockStyle).toLowerCase())) {
        outgoing.softLockStyle = String(msg.softLockStyle).toLowerCase();
      }
      if (msg.windowMinimized !== undefined) outgoing.windowMinimized = Boolean(msg.windowMinimized);
      if (typeof msg.message === "string" && msg.message.length > 0) outgoing.message = msg.message;
      if (typeof msg.code === "string" && msg.code.length > 0) outgoing.code = msg.code;

      activeViewer.ws.sendJson(outgoing);

      if (state === "disconnected_by_host") {
        const closingViewer = activeViewer;
        clearViewerTimers(closingViewer);
        closingViewer._stopSent = true;
        activeViewer = null;
        closingViewer.ws.close(BROWSER_STREAM_CLOSE_CODES.DISCONNECTED_BY_HOST, "Disconnected by host");
        notifyStateChange();
      }
    }
  };

  const handleViewerTextMessage = (viewer, payload) => {
    if (!viewer || viewer.ws.closed || viewer !== activeViewer) return;
    let msg;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch {
      viewer.ws.sendJson({ type: "error", error: "Invalid JSON payload" });
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

    const type = String(msg.type || "").trim();
    if (!type) return;

    if (type === "ping") {
      viewer.ws.sendJson({ type: "pong", ts: Date.now() });
      return;
    }

    if (type === "ack") {
      const seq = Number(msg.seq);
      if (!Number.isFinite(seq) || seq < 0) return;
      sendToNative({
        type: "ack",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
        seq: Math.floor(seq),
      });
      return;
    }

    if (type === "pause") {
      viewer.paused = true;
      sendToNative({
        type: "pause",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
      });
      return;
    }

    if (type === "soft_lock") {
      const validated = validateSoftLockPayload(msg);
      if (!validated.ok) {
        viewer.ws.sendJson({ type: "error", error: validated.error });
        return;
      }
      if (!isNativeConnected()) {
        viewer.ws.sendJson({
          type: "status",
          streamId: viewer.streamId,
          state: "native_offline",
          message: "Mac 原生客户端未连接，无法执行隐私遮罩操作",
        });
        return;
      }
      sendToNative({
        type: "soft_lock",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
        ...validated.command,
      });
      return;
    }

    if (!ACTIVE_VIEWER_MESSAGE_TYPES.has(type)) {
      return;
    }

    if (type === "start") {
      touchViewerActivity(viewer);
      startStreamForViewer(viewer, msg);
      return;
    }

    if (type === "resume") {
      touchViewerActivity(viewer);
      viewer.paused = false;
      const resumePayload = {
        type: "resume",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
      };
      if (msg.maxWidth !== undefined) {
        resumePayload.maxWidth = Math.round(clampNumber(msg.maxWidth, 360, 1280, 960));
        if (viewer.activeStartParams) {
          viewer.activeStartParams.maxWidth = resumePayload.maxWidth;
        }
      }
      if (msg.quality !== undefined) {
        resumePayload.quality = clampNumber(msg.quality, 0.3, 0.85, 0.65);
        if (viewer.activeStartParams) {
          viewer.activeStartParams.quality = resumePayload.quality;
        }
      }
      sendToNative(resumePayload);
      return;
    }

    if (type === "tap") {
      const rawNx = Number(msg.nx);
      const rawNy = Number(msg.ny);
      if (!Number.isFinite(rawNx) || !Number.isFinite(rawNy)) {
        viewer.ws.sendJson({ type: "error", error: "Invalid tap coordinates" });
        return;
      }
      const nx = clampNumber(rawNx, 0, 1, 0);
      const ny = clampNumber(rawNy, 0, 1, 0);
      const button = String(msg.button || "left").trim().toLowerCase() === "right" ? "right" : "left";
      const clicks = Number(msg.clicks) === 2 ? 2 : 1;
      touchViewerActivity(viewer);
      sendToNative({
        type: "tap",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
        nx,
        ny,
        button,
        clicks,
      });
      return;
    }

    if (type === "scroll") {
      const rawNx = Number(msg.nx);
      const rawNy = Number(msg.ny);
      if (!Number.isFinite(rawNx) || !Number.isFinite(rawNy)) {
        viewer.ws.sendJson({ type: "error", error: "Invalid scroll coordinates" });
        return;
      }
      const nx = clampNumber(rawNx, 0, 1, 0);
      const ny = clampNumber(rawNy, 0, 1, 0);
      const deltaX = clampNumber(msg.deltaX ?? 0, -MAX_SCROLL_DELTA, MAX_SCROLL_DELTA, 0);
      const deltaY = clampNumber(msg.deltaY ?? 0, -MAX_SCROLL_DELTA, MAX_SCROLL_DELTA, 0);
      touchViewerActivity(viewer);
      sendToNative({
        type: "scroll",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
        nx,
        ny,
        deltaX,
        deltaY,
      });
      return;
    }

    if (type === "insert_text") {
      if (typeof msg.text !== "string") {
        viewer.ws.sendJson({ type: "error", error: "Invalid insert_text payload" });
        return;
      }
      if (msg.text.length === 0) return;
      if (msg.text.length > MAX_INSERT_TEXT_LENGTH) {
        viewer.ws.sendJson({
          type: "error",
          error: `insert_text exceeds maximum length (${MAX_INSERT_TEXT_LENGTH})`,
        });
        return;
      }
      touchViewerActivity(viewer);
      sendToNative({
        type: "insert_text",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
        text: msg.text,
      });
      return;
    }

    if (type === "key") {
      const validated = validateKeyPayload(msg);
      if (!validated.ok) {
        viewer.ws.sendJson({ type: "error", error: validated.error });
        return;
      }
      touchViewerActivity(viewer);
      sendToNative({
        type: "key",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
        key: validated.key,
        modifiers: validated.modifiers,
      });
      return;
    }

    if (type === "nav") {
      const action = String(msg.action || "").trim().toLowerCase();
      if (!ALLOWED_NAV_ACTIONS.has(action)) {
        viewer.ws.sendJson({ type: "error", error: "Invalid nav action" });
        return;
      }
      const payloadOut = {
        type: "nav",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
        action,
      };
      if (action === "goto") {
        const rawUrl = typeof msg.url === "string" ? msg.url.trim() : "";
        if (!rawUrl || rawUrl.length > MAX_NAV_URL_LENGTH) {
          viewer.ws.sendJson({ type: "error", error: "Invalid navigation URL" });
          return;
        }
        let parsedUrl;
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          viewer.ws.sendJson({ type: "error", error: "Malformed navigation URL" });
          return;
        }
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
          viewer.ws.sendJson({ type: "error", error: "Unsupported navigation URL protocol" });
          return;
        }
        payloadOut.url = parsedUrl.toString();
      }
      touchViewerActivity(viewer);
      sendToNative(payloadOut);
    }
  };

  const handleNativeUpgrade = async (req, socket, head, reqOpts = {}) => {
    ensureSocketErrorGuard(socket);
    let urlObj;
    try {
      urlObj = parseRequestUrl(req);
    } catch {
      writeHttpRejection(socket, 400, "Bad Request", {}, "Malformed request URL");
      return true;
    }

    if (!matchNativeBrowserStreamPath(urlObj.pathname)) {
      return false;
    }

    // Strict loopback-only check: reject forceAuth tunnel or any non-local request with 403
    const forceAuth = Boolean(reqOpts.forceAuth);
    if (typeof authenticateNativeUpgrade === "function") {
      try {
        const authRes = await authenticateNativeUpgrade(req, urlObj, reqOpts);
        if (!authRes || !authRes.ok) {
          const status = Number.isInteger(authRes?.statusCode) ? authRes.statusCode : 403;
          writeHttpRejection(
            socket,
            status,
            status === 403 ? "Forbidden" : "Unauthorized",
            {},
            authRes?.error || "Forbidden: native browser stream requires local loopback",
          );
          return true;
        }
      } catch (err) {
        writeHttpRejection(
          socket,
          403,
          "Forbidden",
          {},
          err?.message || "Forbidden: native browser stream requires local loopback",
        );
        return true;
      }
    } else if (forceAuth || !isTrustedLocalRequest(req, { allowLoopbackBypass: true, forceAuth })) {
      writeHttpRejection(
        socket,
        403,
        "Forbidden",
        {},
        "Forbidden: native browser stream requires trusted local loopback connection",
      );
      return true;
    }

    const headerCheck = validateUpgradeHeaders(req);
    if (!headerCheck.ok) {
      writeHttpRejection(
        socket,
        headerCheck.statusCode,
        headerCheck.statusText,
        headerCheck.extraHeaders,
        headerCheck.body,
      );
      return true;
    }

    if (socket.destroyed) return true;
    if (!writeUpgradeHandshake(socket, headerCheck.key)) {
      return true;
    }

    // Supersede any existing stale native connection cleanly without emitting native_offline
    if (nativeConn) {
      const prevNative = nativeConn;
      nativeConn = null;
      prevNative._superseded = true;
      prevNative.ws.close(BROWSER_STREAM_CLOSE_CODES.PREEMPTED, "Replaced by new native connection");
    }

    const conn = {
      ws: null,
      connectedAt: Date.now(),
      _superseded: false,
    };

    conn.ws = new WsConnection(socket, {
      maxPayloadBytes,
      maxMessageBytes,
      maxBacklogBytes: maxSocketBacklogBytes,
      pingIntervalMs,
      logger,
      onMessage: (opcode, payload) => {
        if (conn !== nativeConn) return;
        if (opcode === WS_OPCODES.BINARY) {
          handleNativeBinaryFrame(payload);
        } else if (opcode === WS_OPCODES.TEXT) {
          handleNativeTextMessage(payload);
        }
      },
      onClose: () => {
        if (conn !== nativeConn || conn._superseded) return;
        nativeConn = null;
        nativeDisplayState = null;
        if (activeViewer && !activeViewer.ws.closed) {
          activeViewer.started = false;
          activeViewer.paused = false;
          activeViewer.activeStartParams = null;
        }
        notifyStateChange();
        if (activeViewer && !activeViewer.ws.closed) {
          activeViewer.ws.sendJson({
            type: "status",
            streamId: activeViewer.streamId,
            state: "native_offline",
            message: "Mac 原生客户端已断开，无法继续投屏",
          });
        }
      },
    });

    nativeConn = conn;
    nativeDisplayState = createDefaultNativeDisplayState();
    if (activeViewer && !activeViewer.ws.closed) {
      activeViewer.started = false;
      activeViewer.paused = false;
      activeViewer.activeStartParams = null;
    }
    conn.ws.attach();
    notifyStateChange();

    if (activeViewer && !activeViewer.ws.closed) {
      activeViewer.ws.sendJson({
        type: "display_state",
        streamId: activeViewer.streamId,
        ...nativeDisplayState,
      });
    }

    if (head && head.length > 0) {
      conn.ws.feed(head);
    }
    return true;
  };

  const handleViewerUpgrade = async (req, socket, head, reqOpts = {}) => {
    ensureSocketErrorGuard(socket);
    let urlObj;
    try {
      urlObj = parseRequestUrl(req);
    } catch {
      writeHttpRejection(socket, 400, "Bad Request", {}, "Malformed request URL");
      return true;
    }

    const matched = matchBrowserStreamViewerPath(urlObj.pathname);
    if (!matched) {
      return false;
    }
    if (matched.invalidEncoding) {
      writeHttpRejection(socket, 400, "Bad Request", {}, "Invalid URL encoding");
      return true;
    }

    const headerCheck = validateUpgradeHeaders(req);
    if (!headerCheck.ok) {
      writeHttpRejection(
        socket,
        headerCheck.statusCode,
        headerCheck.statusText,
        headerCheck.extraHeaders,
        headerCheck.body,
      );
      return true;
    }

    let remoteSessionId = null;
    if (typeof authenticateViewerUpgrade === "function") {
      try {
        const authRes = await authenticateViewerUpgrade(req, urlObj, reqOpts);
        if (!authRes || !authRes.ok) {
          const status = Number.isInteger(authRes?.statusCode) ? authRes.statusCode : 401;
          const text = status === 403 ? "Forbidden" : "Unauthorized";
          writeHttpRejection(socket, status, text, {}, authRes?.error || text);
          return true;
        }
        remoteSessionId = authRes?.auth?.session?.id || null;
      } catch (err) {
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 401;
        writeHttpRejection(
          socket,
          status,
          status === 403 ? "Forbidden" : "Unauthorized",
          {},
          err?.message || "Unauthorized",
        );
        return true;
      }
    }

    if (socket.destroyed) return true;

    const { chatId } = matched;
    if (typeof validateChat === "function") {
      try {
        validateChat(chatId);
      } catch (err) {
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 404;
        writeHttpRejection(
          socket,
          status,
          status === 404 ? "Not Found" : "Bad Request",
          {},
          err?.message || "Chat not found",
        );
        return true;
      }
    }

    if (socket.destroyed) return true;
    if (!writeUpgradeHandshake(socket, headerCheck.key)) {
      return true;
    }

    // Single-controller exclusivity: preempt previous active viewer only after new viewer is authorized & upgraded
    if (activeViewer && !activeViewer.ws.closed) {
      const prevViewer = activeViewer;
      const prevStreamId = prevViewer.streamId;
      clearViewerTimers(prevViewer);
      prevViewer._preempted = true;
      prevViewer._stopSent = true;
      activeViewer = null;
      prevViewer.ws.sendJson({
        type: "status",
        streamId: prevStreamId,
        state: "preempted",
        message: "已被新的远程会话接管",
      });
      prevViewer.ws.close(BROWSER_STREAM_CLOSE_CODES.PREEMPTED, "Preempted by new remote session");
      sendToNative({ type: "stop", streamId: prevStreamId });
    }

    const now = Date.now();
    const target = normalizeTarget(urlObj.searchParams.get("target"), "foreground");
    const tabId = normalizeTabId(urlObj.searchParams.get("tabId"), null);
    const streamId = `bstream_${now}_${crypto.randomBytes(6).toString("hex")}`;

    const viewer = {
      streamId,
      chatId,
      target,
      tabId,
      startedAt: now,
      lastActivityAt: now,
      started: false,
      paused: false,
      activeStartParams: null,
      droppedFrames: 0,
      _remoteSessionId: remoteSessionId,
      _preempted: false,
      _stopSent: false,
      idleTimer: null,
      autoStartTimer: null,
      ws: null,
    };

    viewer.ws = new WsConnection(socket, {
      maxPayloadBytes,
      maxMessageBytes,
      maxBacklogBytes: maxSocketBacklogBytes,
      pingIntervalMs,
      logger,
      onMessage: (opcode, payload) => {
        if (opcode !== WS_OPCODES.TEXT) return;
        handleViewerTextMessage(viewer, payload);
      },
      onClose: () => {
        clearViewerTimers(viewer);
        if (viewer !== activeViewer) return;
        activeViewer = null;
        if (!viewer._stopSent) {
          viewer._stopSent = true;
          sendToNative({ type: "stop", streamId: viewer.streamId });
        }
        notifyStateChange();
      },
    });

    activeViewer = viewer;
    viewer.ws.attach();

    if (!isNativeConnected()) {
      viewer.ws.sendJson({
        type: "status",
        streamId: viewer.streamId,
        state: "native_offline",
        message: "Mac 原生客户端未连接，无法投屏原生浏览器",
      });
    } else if (nativeDisplayState) {
      viewer.ws.sendJson({
        type: "display_state",
        streamId: viewer.streamId,
        ...nativeDisplayState,
      });
    }

    resetIdleTimer(viewer);

    if (autoStartDelayMs > 0) {
      viewer.autoStartTimer = setTimeout(() => {
        viewer.autoStartTimer = null;
        if (viewer !== activeViewer || viewer.ws.closed || viewer.started) return;
        if (!isNativeConnected()) return;
        startStreamForViewer(viewer, {});
      }, autoStartDelayMs);
      viewer.autoStartTimer.unref?.();
    }

    notifyStateChange();

    if (head && head.length > 0) {
      viewer.ws.feed(head);
    }
    return true;
  };

  const handleUpgrade = async (req, socket, head, reqOpts = {}) => {
    if (await handleNativeUpgrade(req, socket, head, reqOpts)) return true;
    if (await handleViewerUpgrade(req, socket, head, reqOpts)) return true;
    return false;
  };

  const attachServer = (httpServer, reqOpts = {}) => {
    if (!httpServer || typeof httpServer.on !== "function") return () => {};
    const onUpgrade = (req, socket, head) => {
      ensureSocketErrorGuard(socket);
      Promise.resolve(handleUpgrade(req, socket, head, reqOpts))
        .then((handled) => {
          if (!handled && !socket.destroyed && httpServer.listenerCount("upgrade") <= 1) {
            writeHttpRejection(socket, 404, "Not Found", {}, "WebSocket endpoint not found");
          }
        })
        .catch((err) => {
          logger?.error?.(`[browser-stream-ws] upgrade error: ${err?.message || err}`);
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

  const closeRevokedSessions = (revokedSessionId = null) => {
    if (!activeViewer || activeViewer.ws.closed) return 0;
    const sid = activeViewer._remoteSessionId;
    if (!sid) return 0;
    if (revokedSessionId !== null && sid !== revokedSessionId) return 0;

    const viewer = activeViewer;
    clearViewerTimers(viewer);
    viewer.ws.sendJson({
      type: "status",
      streamId: viewer.streamId,
      state: "session_revoked",
      message: "远程会话已失效，已断开远程画面",
    });
    if (!viewer._stopSent) {
      viewer._stopSent = true;
      sendToNative({ type: "stop", streamId: viewer.streamId });
    }
    activeViewer = null;
    viewer.ws.close(BROWSER_STREAM_CLOSE_CODES.SESSION_REVOKED, "Session revoked");
    notifyStateChange();
    return 1;
  };

  const sendSoftLockCommand = (payload) => {
    const validated = validateSoftLockPayload(payload);
    if (!validated.ok) {
      return {
        ok: false,
        statusCode: 400,
        code: "INVALID_SOFT_LOCK_PAYLOAD",
        error: validated.error,
      };
    }
    if (!isNativeConnected()) {
      return {
        ok: false,
        statusCode: 503,
        code: "NATIVE_STREAM_OFFLINE",
        error: "Mac 原生客户端未连接，无法执行隐私遮罩操作",
      };
    }

    const wireMsg = {
      type: "soft_lock",
      ...(activeViewer && !activeViewer.ws.closed
        ? { streamId: activeViewer.streamId, chatId: activeViewer.chatId }
        : {}),
      ...validated.command,
    };
    if (!sendToNative(wireMsg)) {
      return {
        ok: false,
        statusCode: 503,
        code: "NATIVE_STREAM_OFFLINE",
        error: "Mac 原生客户端连接已中断，无法执行隐私遮罩操作",
      };
    }
    return {
      ok: true,
      command: validated.command,
      nativeDisplayState: nativeDisplayState ? { ...nativeDisplayState } : null,
    };
  };

  const getActiveSessionSummary = () => {
    if (!activeViewer || activeViewer.ws.closed) return null;
    return {
      chatId: activeViewer.chatId,
      target: activeViewer.target,
      tabId: activeViewer.tabId,
      startedAt: activeViewer.startedAt,
      lastActivityAt: activeViewer.lastActivityAt,
    };
  };

  const getNativeDisplayState = () => {
    if (!isNativeConnected() || !nativeDisplayState) return null;
    return { ...nativeDisplayState };
  };

  const getStats = () => ({
    nativeConnected: isNativeConnected(),
    hasActiveViewer: Boolean(activeViewer && !activeViewer.ws.closed),
    activeStreamId: activeViewer && !activeViewer.ws.closed ? activeViewer.streamId : null,
    droppedFrames,
    forwardedFrames,
    activeSession: getActiveSessionSummary(),
  });

  const closeAll = (code = 1001, reason = "Server shutting down") => {
    if (activeViewer) {
      const viewer = activeViewer;
      clearViewerTimers(viewer);
      viewer._stopSent = true;
      activeViewer = null;
      try {
        viewer.ws.close(code, reason);
      } catch {
        viewer.ws.terminate();
      }
    }
    if (nativeConn) {
      const native = nativeConn;
      native._superseded = true;
      nativeConn = null;
      nativeDisplayState = null;
      try {
        native.ws.close(code, reason);
      } catch {
        native.ws.terminate();
      }
    }
  };

  return {
    handleNativeUpgrade,
    handleViewerUpgrade,
    handleUpgrade,
    attachServer,
    isNativeConnected,
    getActiveSessionSummary,
    getNativeDisplayState,
    sendSoftLockCommand,
    closeRevokedSessions,
    getStats,
    closeAll,
  };
}

export default createBrowserStreamWsServer;
