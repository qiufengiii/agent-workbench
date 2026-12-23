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
const DEFAULT_LOCKED_USE_TIMEOUT_MS = 15_000;
const MIN_LOCKED_USE_TIMEOUT_MS = 100;
const MAX_LOCKED_USE_TIMEOUT_MS = 120_000;
const VIEWER_AUTO_UNLOCK_THROTTLE_MS = 1_500;
const VIEWER_LEASE_RENEW_THROTTLE_MS = 30_000;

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

function createDefaultNativeDisplayState(now = Date.now(), connSeq = 0) {
  return {
    screenLocked: false,
    displayAsleep: false,
    softLockActive: false,
    softLockStyle: "black",
    accessibilityGranted: false,
    windowMinimized: false,
    lockedUseActive: false,
    keychainLocked: null,
    stateReported: false,
    nativeConnSeq: connSeq,
    updatedAt: now,
  };
}

function createDefaultLockedUseState(now = Date.now()) {
  return {
    active: false,
    lockedUseActive: false,
    state: "idle",
    keychainLocked: null,
    curtainActive: false,
    curtainStyle: "black",
    pluginInstalled: null,
    pluginVersion: "",
    helperReady: null,
    credentialStored: null,
    lastError: "",
    lastUnlockAt: null,
    lastRelockAt: null,
    sessionExpiresAt: null,
    updatedAt: now,
  };
}

function mergeNativeLockedUseState(current, incoming, now = Date.now()) {
  const base = current ? { ...current } : createDefaultLockedUseState(now);
  if (!incoming || typeof incoming !== "object") return { state: base, changed: !current };
  const src =
    incoming.lockedUseState && typeof incoming.lockedUseState === "object" && !Array.isArray(incoming.lockedUseState)
      ? { ...incoming, ...incoming.lockedUseState }
      : incoming;

  let changed = !current;
  const next = { ...base };

  const activeInput =
    src.lockedUseActive !== undefined
      ? src.lockedUseActive
      : src.active !== undefined
        ? src.active
        : undefined;
  if (activeInput !== undefined) {
    const nextActive = Boolean(activeInput);
    if (next.active !== nextActive || next.lockedUseActive !== nextActive) changed = true;
    next.active = nextActive;
    next.lockedUseActive = nextActive;
  }

  for (const boolField of ["keychainLocked", "pluginInstalled", "helperReady", "credentialStored", "clamshellClosed"]) {
    if (src[boolField] === true || src[boolField] === false) {
      if (next[boolField] !== src[boolField]) changed = true;
      next[boolField] = src[boolField];
    } else if (src[boolField] === null && next[boolField] !== null) {
      next[boolField] = null;
      changed = true;
    }
  }

  if (src.brokerReady === true || src.brokerReady === false) {
    if (next.helperReady !== src.brokerReady) changed = true;
    next.helperReady = src.brokerReady;
  }

  if (typeof src.activeLeaseId === "string" || src.activeLeaseId === null) {
    const val = src.activeLeaseId ? String(src.activeLeaseId) : null;
    if (next.activeLeaseId !== val) {
      next.activeLeaseId = val;
      changed = true;
    }
  }

  if (typeof src.lastRelockReason === "string" || src.lastRelockReason === null) {
    const val = src.lastRelockReason ? String(src.lastRelockReason) : "";
    if (next.lastRelockReason !== val) {
      next.lastRelockReason = val;
      changed = true;
    }
  }

  if (typeof src.socketPath === "string" && next.socketPath !== src.socketPath) {
    next.socketPath = src.socketPath;
    changed = true;
  }

  if (typeof src.sessionUuid === "string" && src.sessionUuid.trim()) {
    const cleanUuid = src.sessionUuid.trim();
    if (next.sessionUuid !== cleanUuid) {
      next.sessionUuid = cleanUuid;
      changed = true;
    }
  }

  if (src.ticketConsumed === true || src.ticketConsumed === false) {
    if (next.ticketConsumed !== src.ticketConsumed) {
      next.ticketConsumed = src.ticketConsumed;
      changed = true;
    }
  }

  if (src.screenLocked === true || src.screenLocked === false) {
    if (next.screenLocked !== src.screenLocked) {
      next.screenLocked = src.screenLocked;
      changed = true;
    }
  }

  if (src.source === "native" || src.source === "server") {
    if (next.source !== src.source) {
      next.source = src.source;
      changed = true;
    }
  }

  if (src.curtainActive !== undefined) {
    const nextCurtain = Boolean(src.curtainActive);
    if (next.curtainActive !== nextCurtain) changed = true;
    next.curtainActive = nextCurtain;
  }

  if (typeof src.curtainStyle === "string" && src.curtainStyle.trim()) {
    const style = src.curtainStyle.trim().toLowerCase();
    if (ALLOWED_SOFT_LOCK_STYLES.has(style) && next.curtainStyle !== style) {
      next.curtainStyle = style;
      changed = true;
    }
  }

  const rawPhase = src.phase !== undefined ? src.phase : src.state;
  if (typeof rawPhase === "string" && rawPhase.trim()) {
    const cleanPhase = rawPhase.trim().toLowerCase();
    if (next.state !== cleanPhase) {
      next.state = cleanPhase;
      changed = true;
    }
  }

  if (typeof src.pluginVersion === "string" && next.pluginVersion !== src.pluginVersion) {
    next.pluginVersion = src.pluginVersion;
    changed = true;
  }

  const errText =
    src.lastError !== undefined
      ? src.lastError === null
        ? ""
        : String(src.lastError)
      : src.error !== undefined && src.ok === false
        ? src.error === null
          ? ""
          : String(src.error)
        : undefined;
  const hasExplicitNonEmptyError =
    (typeof src.lastError === "string" && src.lastError.trim().length > 0) ||
    (typeof src.error === "string" && src.error.trim().length > 0);
  if (errText !== undefined) {
    const normalizedErr = next.lockedUseActive === true && !hasExplicitNonEmptyError ? "" : errText;
    if (next.lastError !== normalizedErr) {
      next.lastError = normalizedErr;
      changed = true;
    }
  } else if (next.lockedUseActive === true && !hasExplicitNonEmptyError && next.lastError !== "") {
    next.lastError = "";
    changed = true;
  }

  const tsAliases = [
    ["lastUnlockAt", src.lastUnlockAt !== undefined ? src.lastUnlockAt : src.unlockedAt],
    ["lastRelockAt", src.lastRelockAt],
    ["sessionExpiresAt", src.sessionExpiresAt !== undefined ? src.sessionExpiresAt : src.expiresAt],
  ];
  for (const [tsField, rawTs] of tsAliases) {
    if (rawTs !== undefined) {
      const n = Number(rawTs);
      const normalized = Number.isFinite(n) && n > 0 ? n : null;
      if (next[tsField] !== normalized) {
        next[tsField] = normalized;
        changed = true;
      }
    }
  }

  const incomingTs = Number(src.updatedAt);
  next.updatedAt = Number.isFinite(incomingTs) && incomingTs > 0 ? incomingTs : now;
  return { state: next, changed };
}

function hasAnyLockedUseStateField(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.lockedUseState && typeof msg.lockedUseState === "object") return true;
  return (
    msg.lockedUseActive !== undefined ||
    msg.active !== undefined ||
    msg.keychainLocked !== undefined ||
    msg.curtainActive !== undefined ||
    msg.curtainStyle !== undefined ||
    msg.pluginInstalled !== undefined ||
    msg.pluginVersion !== undefined ||
    msg.helperReady !== undefined ||
    msg.credentialStored !== undefined ||
    msg.phase !== undefined ||
    msg.sessionExpiresAt !== undefined ||
    msg.expiresAt !== undefined ||
    msg.lastUnlockAt !== undefined ||
    msg.unlockedAt !== undefined ||
    msg.lastRelockAt !== undefined ||
    msg.lastRelockReason !== undefined ||
    msg.brokerReady !== undefined ||
    msg.clamshellClosed !== undefined ||
    msg.socketPath !== undefined ||
    msg.activeLeaseId !== undefined ||
    msg.sessionUuid !== undefined ||
    msg.ticketConsumed !== undefined ||
    msg.lastError !== undefined
  );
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
    "lockedUseActive",
  ]) {
    if (src[field] !== undefined) {
      const nextVal = Boolean(src[field]);
      if (next[field] !== nextVal) changed = true;
      next[field] = nextVal;
    }
  }

  if (src.screenLocked !== undefined && next.stateReported !== true) {
    next.stateReported = true;
    changed = true;
  }

  if (src.keychainLocked === true || src.keychainLocked === false) {
    if (next.keychainLocked !== src.keychainLocked) changed = true;
    next.keychainLocked = src.keychainLocked;
  } else if (src.keychainLocked === null && next.keychainLocked !== null) {
    next.keychainLocked = null;
    changed = true;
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
    msg.windowMinimized !== undefined ||
    msg.lockedUseActive !== undefined ||
    msg.keychainLocked !== undefined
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
  onLockedUseStateChange = null,
  onViewerChange = null,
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
  let nativeConnSeq = 0;
  let activeViewer = null;
  let nativeDisplayState = null;
  let nativeLockedUseState = null;
  let lastLockedUseConfig = null;
  let manualLockActive = false;
  let manualLockSawLocked = false;
  const pendingLockedUseRequests = new Map(); // requestId -> { resolve, timer }
  let droppedFrames = 0;
  let forwardedFrames = 0;

  const notifyStateChange = () => {
    try {
      onStateChange?.();
    } catch (err) {
      logger?.warn?.(`[browser-stream-ws] onStateChange error: ${err?.message || err}`);
    }
  };

  const notifyLockedUseStateChange = () => {
    try {
      onLockedUseStateChange?.(nativeLockedUseState ? { ...nativeLockedUseState } : null);
    } catch (err) {
      logger?.warn?.(`[browser-stream-ws] onLockedUseStateChange error: ${err?.message || err}`);
    }
  };

  const notifyViewerChange = (event) => {
    try {
      onViewerChange?.(event);
    } catch (err) {
      logger?.warn?.(`[browser-stream-ws] onViewerChange error: ${err?.message || err}`);
    }
  };

  const updateManualLockStateFromNative = (prevScreenLocked = false) => {
    if (!nativeDisplayState) return;
    if (prevScreenLocked && nativeDisplayState.screenLocked === false && activeViewer && !activeViewer.ws.closed) {
      activeViewer.lastAutoUnlockNotifyAt = 0;
    }
    if (!manualLockActive) return;
    if (nativeDisplayState.screenLocked === true && nativeDisplayState.lockedUseActive !== true) {
      manualLockSawLocked = true;
      return;
    }
    if (manualLockSawLocked && nativeDisplayState.screenLocked === false) {
      manualLockActive = false;
      manualLockSawLocked = false;
    }
  };

  const clearManualLockSuppression = () => {
    manualLockActive = false;
    manualLockSawLocked = false;
  };

  const markManualLockMac = (viewer = null) => {
    manualLockActive = true;
    manualLockSawLocked = Boolean(
      nativeDisplayState?.screenLocked === true && nativeDisplayState?.lockedUseActive !== true,
    );
    const targetViewer = viewer && !viewer.ws.closed ? viewer : null;
    if (targetViewer) {
      targetViewer.lastAutoUnlockNotifyAt = 0;
      targetViewer.lastLeaseRenewNotifyAt = 0;
    }
    notifyViewerChange({
      active: false,
      reason: "lock_mac",
      streamId: targetViewer ? targetViewer.streamId : "",
      chatId: targetViewer ? targetViewer.chatId : "",
    });
  };

  const maybeNotifyViewerActive = (viewer, type) => {
    if (!viewer || viewer.ws.closed || viewer !== activeViewer) return;
    if (manualLockActive) return;
    if (!isNativeConnected() || !nativeDisplayState) return;
    const needsUnlock = nativeDisplayState.screenLocked === true;
    const needsRenew = nativeDisplayState.lockedUseActive === true;
    if (!needsUnlock && !needsRenew) return;
    const now = Date.now();
    if (needsUnlock) {
      if (now - viewer.lastAutoUnlockNotifyAt < VIEWER_AUTO_UNLOCK_THROTTLE_MS) return;
      viewer.lastAutoUnlockNotifyAt = now;
    } else {
      if (now - viewer.lastLeaseRenewNotifyAt < VIEWER_LEASE_RENEW_THROTTLE_MS) return;
      viewer.lastLeaseRenewNotifyAt = now;
    }
    notifyViewerChange({
      active: true,
      reason: `viewer_${type}`,
      streamId: viewer.streamId,
      chatId: viewer.chatId,
    });
  };

  const settleAllPendingLockedUseRequests = (code, error) => {
    if (pendingLockedUseRequests.size === 0) return;
    for (const [requestId, entry] of pendingLockedUseRequests.entries()) {
      clearTimeout(entry.timer);
      pendingLockedUseRequests.delete(requestId);
      try {
        entry.resolve({
          ok: false,
          statusCode: 503,
          code,
          error,
          requestId,
        });
      } catch {
        // Ignore settlement errors
      }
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
    notifyViewerChange({ active: false, reason: "idle_timeout", streamId: viewer.streamId, chatId: viewer.chatId });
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
      const prevScreenLocked = Boolean(nativeDisplayState?.screenLocked);
      const merged = mergeNativeDisplayState(nativeDisplayState, msg);
      nativeDisplayState = merged.state;
      let luChanged = false;
      if (msg.lockedUseActive !== undefined || msg.keychainLocked !== undefined || hasAnyLockedUseStateField(msg)) {
        const mergedLu = mergeNativeLockedUseState(nativeLockedUseState, msg);
        nativeLockedUseState = mergedLu.state;
        luChanged = mergedLu.changed;
      }
      updateManualLockStateFromNative(prevScreenLocked);
      if (type === "hello" && lastLockedUseConfig) {
        sendToNative({ type: "locked_use_config", ...lastLockedUseConfig });
      }
      if (luChanged) {
        notifyLockedUseStateChange();
      }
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

    if (type === "locked_use_state") {
      const mergedLu = mergeNativeLockedUseState(nativeLockedUseState, msg);
      nativeLockedUseState = mergedLu.state;
      const dsPatch = {
        lockedUseActive: nativeLockedUseState.lockedUseActive,
        ...(nativeLockedUseState.keychainLocked !== null ? { keychainLocked: nativeLockedUseState.keychainLocked } : {}),
        ...(msg.screenLocked !== undefined ? { screenLocked: msg.screenLocked } : {}),
        ...(msg.displayAsleep !== undefined ? { displayAsleep: msg.displayAsleep } : {}),
      };
      const prevScreenLocked = Boolean(nativeDisplayState?.screenLocked);
      const mergedDs = mergeNativeDisplayState(nativeDisplayState, dsPatch);
      nativeDisplayState = mergedDs.state;
      updateManualLockStateFromNative(prevScreenLocked);
      notifyLockedUseStateChange();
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

    if (type === "locked_use_result") {
      if (hasAnyLockedUseStateField(msg)) {
        const mergedLu = mergeNativeLockedUseState(nativeLockedUseState, msg);
        nativeLockedUseState = mergedLu.state;
        const dsPatch = {
          ...(msg.lockedUseActive !== undefined || msg.active !== undefined
            ? { lockedUseActive: nativeLockedUseState.lockedUseActive }
            : {}),
          ...(nativeLockedUseState.keychainLocked !== null
            ? { keychainLocked: nativeLockedUseState.keychainLocked }
            : {}),
          ...(msg.screenLocked !== undefined ? { screenLocked: msg.screenLocked } : {}),
        };
        const prevScreenLocked = Boolean(nativeDisplayState?.screenLocked);
        if (Object.keys(dsPatch).length > 0) {
          nativeDisplayState = mergeNativeDisplayState(nativeDisplayState, dsPatch).state;
        }
        if (msg.ok && (msg.lockedUseActive === true || msg.active === true)) {
          manualLockActive = false;
          manualLockSawLocked = false;
        }
        updateManualLockStateFromNative(prevScreenLocked);
        notifyLockedUseStateChange();
        notifyStateChange();
      } else if (msg.ok && (msg.lockedUseActive === true || msg.active === true)) {
        manualLockActive = false;
        manualLockSawLocked = false;
      }
      const requestId = typeof msg.requestId === "string" ? msg.requestId.trim() : "";
      if (requestId && pendingLockedUseRequests.has(requestId)) {
        const entry = pendingLockedUseRequests.get(requestId);
        pendingLockedUseRequests.delete(requestId);
        clearTimeout(entry.timer);
        entry.resolve({
          ...msg,
          ok: Boolean(msg.ok),
          requestId,
        });
      }
      return;
    }

    if (type === "status") {
      if (hasAnyDisplayStateField(msg)) {
        const prevScreenLocked = Boolean(nativeDisplayState?.screenLocked);
        const merged = mergeNativeDisplayState(nativeDisplayState, msg);
        nativeDisplayState = merged.state;
        updateManualLockStateFromNative(prevScreenLocked);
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
      if (msg.lockedUseActive !== undefined) outgoing.lockedUseActive = Boolean(msg.lockedUseActive);
      if (msg.keychainLocked === true || msg.keychainLocked === false) outgoing.keychainLocked = msg.keychainLocked;
      if (typeof msg.message === "string" && msg.message.length > 0) outgoing.message = msg.message;
      if (typeof msg.code === "string" && msg.code.length > 0) outgoing.code = msg.code;

      activeViewer.ws.sendJson(outgoing);

      if (state === "disconnected_by_host") {
        const closingViewer = activeViewer;
        clearViewerTimers(closingViewer);
        closingViewer._stopSent = true;
        activeViewer = null;
        closingViewer.ws.close(BROWSER_STREAM_CLOSE_CODES.DISCONNECTED_BY_HOST, "Disconnected by host");
        notifyViewerChange({
          active: false,
          reason: "disconnected_by_host",
          streamId: closingViewer.streamId,
          chatId: closingViewer.chatId,
        });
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
      const sent = sendToNative({
        type: "soft_lock",
        streamId: viewer.streamId,
        chatId: viewer.chatId,
        ...validated.command,
      });
      if (sent && validated.command.action === "lock_mac") {
        markManualLockMac(viewer);
      }
      return;
    }

    if (!ACTIVE_VIEWER_MESSAGE_TYPES.has(type)) {
      return;
    }

    if (type === "start") {
      touchViewerActivity(viewer);
      maybeNotifyViewerActive(viewer, type);
      startStreamForViewer(viewer, msg);
      return;
    }

    if (type === "resume") {
      touchViewerActivity(viewer);
      maybeNotifyViewerActive(viewer, type);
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
      maybeNotifyViewerActive(viewer, type);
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
      maybeNotifyViewerActive(viewer, type);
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
      maybeNotifyViewerActive(viewer, type);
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
      maybeNotifyViewerActive(viewer, type);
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
      maybeNotifyViewerActive(viewer, type);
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
        nativeLockedUseState = null;
        manualLockActive = false;
        manualLockSawLocked = false;
        settleAllPendingLockedUseRequests(
          "NATIVE_STREAM_OFFLINE",
          "Mac 原生客户端已断开，受控解锁操作已中止",
        );
        if (activeViewer && !activeViewer.ws.closed) {
          activeViewer.started = false;
          activeViewer.paused = false;
          activeViewer.activeStartParams = null;
        }
        notifyLockedUseStateChange();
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
    nativeConnSeq += 1;
    nativeDisplayState = createDefaultNativeDisplayState(Date.now(), nativeConnSeq);
    nativeLockedUseState = createDefaultLockedUseState();
    if (activeViewer && !activeViewer.ws.closed) {
      activeViewer.started = false;
      activeViewer.paused = false;
      activeViewer.activeStartParams = null;
    }
    conn.ws.attach();
    notifyLockedUseStateChange();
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

    manualLockActive = false;
    manualLockSawLocked = false;

    const viewer = {
      streamId,
      chatId,
      target,
      tabId,
      startedAt: now,
      lastActivityAt: now,
      lastAutoUnlockNotifyAt: 0,
      lastLeaseRenewNotifyAt: isNativeConnected() && nativeDisplayState?.lockedUseActive === true ? now : 0,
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
        notifyViewerChange({ active: false, reason: "viewer_closed", streamId: viewer.streamId, chatId: viewer.chatId });
        notifyStateChange();
      },
    });

    activeViewer = viewer;
    viewer.ws.attach();
    notifyViewerChange({ active: true, reason: "viewer_connected", streamId: viewer.streamId, chatId: viewer.chatId });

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
    notifyViewerChange({ active: false, reason: "session_revoked", streamId: viewer.streamId, chatId: viewer.chatId });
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
    if (validated.command.action === "lock_mac") {
      markManualLockMac(activeViewer && !activeViewer.ws.closed ? activeViewer : null);
    }
    return {
      ok: true,
      command: validated.command,
      nativeDisplayState: nativeDisplayState ? { ...nativeDisplayState } : null,
    };
  };

  const pushLockedUseConfig = (config) => {
    if (!config || typeof config !== "object" || Array.isArray(config)) return false;
    lastLockedUseConfig = { ...config };
    if (!isNativeConnected()) return false;
    return sendToNative({
      type: "locked_use_config",
      ...lastLockedUseConfig,
    });
  };

  const sendLockedUseCommand = (payload, { timeoutMs = DEFAULT_LOCKED_USE_TIMEOUT_MS } = {}) => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return Promise.resolve({
        ok: false,
        statusCode: 400,
        code: "INVALID_LOCKED_USE_PAYLOAD",
        error: "Invalid locked-use payload",
      });
    }
    const type = String(payload.type || "").trim();
    if (!type) {
      return Promise.resolve({
        ok: false,
        statusCode: 400,
        code: "INVALID_LOCKED_USE_PAYLOAD",
        error: "Missing locked-use command type",
      });
    }
    if (!isNativeConnected()) {
      return Promise.resolve({
        ok: false,
        statusCode: 503,
        code: "NATIVE_STREAM_OFFLINE",
        error: "Mac 原生客户端未连接，无法执行受控解锁操作",
      });
    }

    const requestId =
      typeof payload.requestId === "string" && payload.requestId.trim()
        ? payload.requestId.trim()
        : `lu_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
    const boundedTimeoutMs = Math.round(
      clampNumber(timeoutMs, MIN_LOCKED_USE_TIMEOUT_MS, MAX_LOCKED_USE_TIMEOUT_MS, DEFAULT_LOCKED_USE_TIMEOUT_MS),
    );

    if (pendingLockedUseRequests.has(requestId)) {
      return Promise.resolve({
        ok: false,
        statusCode: 409,
        code: "DUPLICATE_REQUEST_ID",
        error: "Duplicate locked-use requestId",
        requestId,
      });
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!pendingLockedUseRequests.has(requestId)) return;
        pendingLockedUseRequests.delete(requestId);
        resolve({
          ok: false,
          statusCode: 504,
          code: "LOCKED_USE_TIMEOUT",
          error: "等待 Mac 原生客户端响应超时",
          requestId,
        });
      }, boundedTimeoutMs);
      timer.unref?.();

      pendingLockedUseRequests.set(requestId, { resolve, timer });
      const sent = sendToNative({ ...payload, type, requestId });
      if (!sent) {
        clearTimeout(timer);
        pendingLockedUseRequests.delete(requestId);
        resolve({
          ok: false,
          statusCode: 503,
          code: "NATIVE_STREAM_OFFLINE",
          error: "Mac 原生客户端连接已中断，无法执行受控解锁操作",
          requestId,
        });
      } else if (type === "locked_use_relock") {
        markManualLockMac(activeViewer && !activeViewer.ws.closed ? activeViewer : null);
      }
    });
  };

  const getLockedUseState = () => {
    if (!isNativeConnected() || !nativeLockedUseState) return null;
    return { ...nativeLockedUseState };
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

  const isAutoUnlockSuppressed = () => manualLockActive;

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
      nativeLockedUseState = null;
      manualLockActive = false;
      manualLockSawLocked = false;
      settleAllPendingLockedUseRequests(
        "NATIVE_STREAM_OFFLINE",
        "服务正在关闭，受控解锁操作已中止",
      );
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
    getLockedUseState,
    isAutoUnlockSuppressed,
    clearManualLockSuppression,
    sendSoftLockCommand,
    sendLockedUseCommand,
    pushLockedUseConfig,
    closeRevokedSessions,
    getStats,
    closeAll,
  };
}

export default createBrowserStreamWsServer;
