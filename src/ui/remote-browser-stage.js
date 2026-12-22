/* ==========================================================================
   Agent Workbench — Remote Native Browser Stage (Canvas Stream + Touch + IME)
   Zero-dependency Vanilla JS (UMD + window.RemoteBrowserStage).
   Connects to /ws/chats/:chatId/browser-stream?target=...&tabId=...
   Binary frame format: [4B UInt32BE metaLen][UTF-8 JSON meta][JPEG bytes]
   ========================================================================== */

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && typeof module.exports === "object") {
    module.exports = api;
  }
  if (typeof define === "function" && define.amd) {
    define([], function () {
      return api;
    });
  }
  if (typeof window !== "undefined" && window && typeof window === "object") {
    window.RemoteBrowserStage = api;
  }
  if (root && typeof root === "object" && root !== (typeof window !== "undefined" ? window : null)) {
    root.RemoteBrowserStage = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MIN_SCALE = 1;
  const MAX_SCALE = 3.5;
  const ZOOM_RESET_THRESHOLD = 1.05;
  const TAP_SLOP_PX = 8;
  const TAP_MAX_DURATION_MS = 450;
  const DOUBLE_CLICK_WINDOW_MS = 320;
  const DOUBLE_CLICK_SLOP_PX = 12;
  const TOUCH_MOUSE_GUARD_MS = 500;
  const SCROLL_FLUSH_MS = 32;
  const RIPPLE_DURATION_MS = 240;
  const DEFAULT_MAX_WIDTH = 960;
  const DEFAULT_QUALITY = 0.65;
  const MAX_META_BYTES = 1024 * 1024;
  const MAX_AUTO_RECONNECTS = 5;
  const RECONNECT_BASE_MS = 1000;
  const LOCK_CONFIRM_TTL_MS = 6000;
  const NOTICE_TTL_MS = 6000;

  const KEYBOARD_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="6" y1="9" x2="6.01" y2="9"/><line x1="10" y1="9" x2="10.01" y2="9"/><line x1="14" y1="9" x2="14.01" y2="9"/><line x1="18" y1="9" x2="18.01" y2="9"/><line x1="8" y1="15" x2="16" y2="15"/></svg>';

  const WS_CLOSE_CODE_TO_STATUS = {
    4001: "preempted",
    4002: "idle_timeout",
    4003: "disconnected_by_host",
    4004: "session_revoked",
  };
  const TERMINAL_SESSION_ENDED = new Set([
    "preempted",
    "disconnected_by_host",
    "idle_timeout",
    "session_revoked",
  ]);
  const DISPLAY_BLOCKING_STATUSES = new Set([
    "screen_locked",
    "display_asleep",
    "window_minimized",
    "native_offline",
  ]);
  const TERMINAL_NO_AUTO_RECONNECT = new Set([
    "screen_locked",
    "display_asleep",
    "window_minimized",
    "slot_missing",
    "native_offline",
    "disconnected_by_host",
    "idle_timeout",
    "preempted",
    "session_revoked",
    "paused",
  ]);

  const STATUS_MAP = {
    connecting: {
      title: "正在连接",
      detail: "",
      actions: ["switch_proxy"],
      dotTone: "muted",
    },
    reconnecting: {
      title: "正在重连",
      detail: "",
      actions: ["retry", "switch_proxy"],
      dotTone: "muted",
    },
    screen_locked: {
      title: "Mac 已锁屏",
      detail: "",
      actions: ["switch_proxy", "retry"],
      dotTone: "error",
    },
    display_asleep: {
      title: "显示器已休眠",
      detail: "",
      actions: ["retry", "switch_proxy"],
      dotTone: "muted",
    },
    window_minimized: {
      title: "窗口已最小化",
      detail: "",
      actions: ["retry", "switch_proxy"],
      dotTone: "muted",
    },
    slot_missing: {
      title: "未找到标签页",
      detail: "",
      actions: ["retry", "switch_proxy"],
      dotTone: "muted",
    },
    native_offline: {
      title: "桌面端离线",
      detail: "",
      actions: ["retry", "switch_proxy"],
      dotTone: "error",
    },
    disconnected_by_host: {
      title: "投屏已断开",
      detail: "",
      actions: ["retry", "switch_proxy"],
      dotTone: "muted",
    },
    idle_timeout: {
      title: "空闲已断开",
      detail: "",
      actions: ["retry", "switch_proxy"],
      dotTone: "muted",
    },
    preempted: {
      title: "其他设备接管",
      detail: "",
      actions: ["retry", "switch_proxy"],
      dotTone: "muted",
    },
    session_revoked: {
      title: "会话已失效",
      detail: "",
      actions: ["relogin", "switch_proxy"],
      dotTone: "error",
    },
    paused: {
      title: "画面已暂停",
      detail: "",
      actions: ["resume", "switch_proxy"],
      dotTone: "muted",
    },
  };

  function clamp(val, min, max) {
    if (!Number.isFinite(val)) return min;
    if (val < min) return min;
    if (val > max) return max;
    return val;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function decodeUtf8Bytes(bytes) {
    if (typeof TextDecoder === "function") {
      return new TextDecoder("utf-8").decode(bytes);
    }
    if (typeof Buffer === "function") {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    }
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }

  /**
   * Parse binary stream frame: [4B UInt32BE metaLen][UTF-8 JSON meta][JPEG bytes]
   * Returns { meta, jpegBytes } or null when malformed/truncated.
   */
  function parseBinaryFrame(input) {
    if (!input) return null;
    let buffer;
    let byteOffset = 0;
    let byteLength = 0;

    if (input instanceof ArrayBuffer) {
      buffer = input;
      byteLength = input.byteLength;
    } else if (ArrayBuffer.isView(input)) {
      buffer = input.buffer;
      byteOffset = input.byteOffset;
      byteLength = input.byteLength;
    } else {
      return null;
    }

    if (byteLength < 5) return null;
    const view = new DataView(buffer, byteOffset, byteLength);
    const metaLen = view.getUint32(0, false);
    if (!Number.isFinite(metaLen) || metaLen <= 0 || metaLen > MAX_META_BYTES) {
      return null;
    }
    const payloadOffset = 4 + metaLen;
    if (payloadOffset >= byteLength) {
      return null;
    }

    let meta;
    try {
      const metaBytes = new Uint8Array(buffer, byteOffset + 4, metaLen);
      const metaText = decodeUtf8Bytes(metaBytes);
      meta = JSON.parse(metaText);
    } catch {
      return null;
    }
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
      return null;
    }

    const jpegBytes = new Uint8Array(buffer, byteOffset + payloadOffset, byteLength - payloadOffset);
    if (jpegBytes.byteLength <= 0) return null;

    return { meta, jpegBytes };
  }

  /**
   * Compute rendered image box inside containerRect under object-fit:contain
   * combined with center-anchored scale + translate(panX, panY).
   */
  function computeContainDrawRect(containerRect, frameWidth, frameHeight, transform) {
    const cw = Number(containerRect?.width);
    const ch = Number(containerRect?.height);
    const fw = Number(frameWidth);
    const fh = Number(frameHeight);
    if (!Number.isFinite(cw) || cw <= 0 || !Number.isFinite(ch) || ch <= 0) return null;
    if (!Number.isFinite(fw) || fw <= 0 || !Number.isFinite(fh) || fh <= 0) return null;

    const rawScale = Number(transform?.scale ?? 1);
    const scale = clamp(Number.isFinite(rawScale) ? rawScale : 1, MIN_SCALE, MAX_SCALE);
    const panX = Number.isFinite(Number(transform?.panX)) ? Number(transform.panX) : 0;
    const panY = Number.isFinite(Number(transform?.panY)) ? Number(transform.panY) : 0;

    const fitScale = Math.min(cw / fw, ch / fh);
    const baseW = fw * fitScale;
    const baseH = fh * fitScale;
    const drawW = baseW * scale;
    const drawH = baseH * scale;
    const drawLeft = (cw - drawW) / 2 + panX;
    const drawTop = (ch - drawH) / 2 + panY;

    return {
      fitScale,
      baseW,
      baseH,
      drawW,
      drawH,
      drawLeft,
      drawTop,
      scale,
      panX,
      panY,
    };
  }

  /**
   * Clamp pan offsets so zoomed canvas cannot be dragged past viewport edges.
   */
  function clampPan(panX, panY, scale, containerRect, frameWidth, frameHeight) {
    const s = clamp(Number(scale) || 1, MIN_SCALE, MAX_SCALE);
    if (s <= 1.001) return { panX: 0, panY: 0 };
    const rect = computeContainDrawRect(containerRect, frameWidth, frameHeight, { scale: 1, panX: 0, panY: 0 });
    if (!rect) return { panX: 0, panY: 0 };
    const maxPanX = Math.max(0, (rect.baseW * s - containerRect.width) / 2);
    const maxPanY = Math.max(0, (rect.baseH * s - containerRect.height) / 2);
    return {
      panX: clamp(Number(panX) || 0, -maxPanX, maxPanX),
      panY: clamp(Number(panY) || 0, -maxPanY, maxPanY),
    };
  }

  /**
   * Map client viewport coordinates to normalized [0, 1] coordinates on the streamed frame.
   * Rejects clicks outside container or inside letterbox margins (returns null).
   */
  function mapClientPointToNormalized(clientX, clientY, containerRect, frameWidth, frameHeight, transform) {
    const cx = Number(clientX);
    const cy = Number(clientY);
    const rectLeft = Number(containerRect?.left ?? 0);
    const rectTop = Number(containerRect?.top ?? 0);
    const rectWidth = Number(containerRect?.width);
    const rectHeight = Number(containerRect?.height);

    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
    if (!Number.isFinite(rectLeft) || !Number.isFinite(rectTop)) return null;
    if (!Number.isFinite(rectWidth) || rectWidth <= 0 || !Number.isFinite(rectHeight) || rectHeight <= 0) {
      return null;
    }

    const draw = computeContainDrawRect(containerRect, frameWidth, frameHeight, transform);
    if (!draw) return null;

    const localX = cx - rectLeft;
    const localY = cy - rectTop;
    const eps = 1e-4;

    if (localX < -eps || localX > rectWidth + eps || localY < -eps || localY > rectHeight + eps) {
      return null;
    }

    const rawNx = (localX - draw.drawLeft) / draw.drawW;
    const rawNy = (localY - draw.drawTop) / draw.drawH;

    if (rawNx < -eps || rawNx > 1 + eps || rawNy < -eps || rawNy > 1 + eps) {
      return null;
    }

    return {
      nx: clamp(rawNx, 0, 1),
      ny: clamp(rawNy, 0, 1),
      localX,
      localY,
    };
  }

  function buildStreamWsUrl({ chatId, target, tabId, locationObj } = {}) {
    const loc = locationObj || (typeof window !== "undefined" ? window.location : null);
    const proto = loc && loc.protocol === "https:" ? "wss:" : "ws:";
    const host = (loc && loc.host) || "127.0.0.1:18765";
    const safeTarget = String(target || "").trim() === "background" ? "background" : "foreground";
    const safeChatId = encodeURIComponent(String(chatId || "").trim());
    const safeTabId = encodeURIComponent(String(tabId || "").trim());
    return `${proto}//${host}/ws/chats/${safeChatId}/browser-stream?target=${encodeURIComponent(safeTarget)}&tabId=${safeTabId}`;
  }

  function normalizeStatusKey(raw) {
    const key = String(raw || "")
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    if (!key) return "";
    if (STATUS_MAP[key]) return key;
    if (key === "streaming" || key === "live" || key === "ready" || key === "active" || key === "ok") return "streaming";
    if (key === "locked" || key === "screenlocked" || key === "screen_lock") return "screen_locked";
    if (key === "asleep" || key === "displayasleep" || key === "sleep") return "display_asleep";
    if (key === "minimized" || key === "windowminimized") return "window_minimized";
    if (key === "missing" || key === "not_found" || key === "tab_missing" || key === "slot_not_found") return "slot_missing";
    if (key === "offline" || key === "host_offline" || key === "native_disconnected") return "native_offline";
    if (key === "host_disconnected" || key === "closed_by_host" || key === "stopped_by_host") return "disconnected_by_host";
    if (key === "idle" || key === "timeout") return "idle_timeout";
    if (key === "replaced" || key === "taken_over") return "preempted";
    if (key === "revoked" || key === "auth_revoked" || key === "unauthorized") return "session_revoked";
    return "";
  }

  function describeStageStatus(statusKey, customMessage = "") {
    const norm = normalizeStatusKey(statusKey) || "reconnecting";
    const base = STATUS_MAP[norm] || STATUS_MAP.reconnecting;
    const extra = String(customMessage || "").trim();
    const detail = extra && extra.toLowerCase() !== norm ? extra : base.detail;
    return {
      key: norm,
      title: base.title,
      detail,
      actions: [...base.actions],
      dotTone: base.dotTone,
    };
  }

  function normalizeDisplayState(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      screenLocked: Boolean(src.screenLocked),
      displayAsleep: Boolean(src.displayAsleep),
      softLockActive: Boolean(src.softLockActive),
      softLockStyle: String(src.softLockStyle || "").trim(),
      accessibilityGranted: Boolean(src.accessibilityGranted),
      windowMinimized: Boolean(src.windowMinimized),
    };
  }

  function deriveDisplayBlockingStatus(displayState, streamConnected) {
    if (streamConnected === false) return "native_offline";
    if (!displayState) return "";
    if (displayState.screenLocked) return "screen_locked";
    if (displayState.displayAsleep) return "display_asleep";
    if (displayState.windowMinimized) return "window_minimized";
    return "";
  }

  function create(containerEl, options = {}) {
    if (!containerEl) {
      throw new Error("RemoteBrowserStage.create requires a valid container element");
    }

    const opts = options && typeof options === "object" ? options : {};
    const WebSocketCtor = opts.WebSocket || (typeof WebSocket === "function" ? WebSocket : null);
    const doc = opts.document || (typeof document !== "undefined" ? document : null);
    const win = opts.window || (typeof window !== "undefined" ? window : null);

    const state = {
      chatId: String(opts.chatId || "").trim(),
      target: String(opts.target || "").trim() === "background" ? "background" : "foreground",
      tabId: String(opts.tabId || "").trim(),
      maxWidth: Number(opts.maxWidth) > 0 ? Math.round(Number(opts.maxWidth)) : DEFAULT_MAX_WIDTH,
      quality: clamp(Number(opts.quality) || DEFAULT_QUALITY, 0.2, 0.95),
      inputMode: opts.inputMode === "cgevent" ? "cgevent" : "appkit",
      scale: 1,
      panX: 0,
      panY: 0,
      frameWidth: 0,
      frameHeight: 0,
      hasFrame: false,
      status: "connecting",
      statusMessage: "",
      lastNotice: "",
      lastNoticeTone: "muted",
      paused: false,
      compactChrome: Boolean(opts.compactChrome),
      imeCollapsed: Boolean(opts.imeCollapsed),
      lockConfirmOpen: false,
      streamConnected: opts.streamConnected !== false,
      displayState: normalizeDisplayState(opts.displayState),
      lockedUse:
        opts.lockedUse && typeof opts.lockedUse === "object"
          ? { ...opts.lockedUse }
          : win?.WorkbenchLockedUse?.getStatus?.() || null,
      lockedUseUnlocking: false,
      lockedUseFetchedForLock: false,
      manualLockRequested: false,
      autoUnlockFailedForLock: false,
      autoUnlockDisabledForLock: false,
      autoUnlockError: "",
      destroyed: false,
      manualClose: false,
      reconnectAttempt: 0,
      lastSeq: 0,
    };

    let lastUiStateSig = "";

    let ws = null;
    let reconnectTimer = null;
    let pauseCloseTimer = null;
    let lockConfirmTimer = null;
    let noticeTimer = null;
    let scrollFlushTimer = null;
    let pendingScroll = null;
    let decodingInFlight = false;
    let pendingFrame = null;
    let connectSeq = 0;

    // Gesture tracking
    let lastTouchAt = 0;
    let lastClick = { time: 0, x: 0, y: 0 };
    let touchState = null;
    let mouseDrag = null;
    const activeTimers = new Set();

    function trackTimeout(fn, ms) {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        fn();
      }, ms);
      id?.unref?.();
      activeTimers.add(id);
      return id;
    }

    function clearTrackedTimeout(id) {
      if (!id) return;
      clearTimeout(id);
      activeTimers.delete(id);
    }

    // Build Calm Monochrome DOM
    containerEl.innerHTML = `
      <div class="rbs-root${state.compactChrome ? " is-compact-chrome" : ""}" data-rbs-root>
        <div class="rbs-topbar" data-rbs-topbar>
          <div class="rbs-topbar-left">
            <span class="rbs-conn-dot" data-rbs-conn-dot aria-hidden="true"></span>
            <span class="rbs-status-label hidden" data-rbs-status-label></span>
            <span class="rbs-softlock-note hidden" data-rbs-softlock-note></span>
          </div>
          <div class="rbs-topbar-right">
            <div class="rbs-mode-seg hidden" data-rbs-input-mode-seg role="radiogroup" aria-label="点击方式">
              <button type="button" class="rbs-seg-btn active" data-rbs-input-mode="appkit" role="radio" aria-checked="true">标准点击</button>
              <button type="button" class="rbs-seg-btn" data-rbs-input-mode="cgevent" role="radio" aria-checked="false">系统光标点击</button>
            </div>
            <div class="rbs-lock-wrap" data-rbs-lock-wrap>
              <button type="button" class="rbs-chip-btn" data-rbs-lock-trigger title="锁定 Mac">锁定 Mac</button>
              <div class="rbs-lock-confirm hidden" data-rbs-lock-confirm role="group" aria-label="确认锁定 Mac">
                <span class="rbs-lock-confirm-text">锁定 Mac？</span>
                <button type="button" class="rbs-chip-btn rbs-chip-confirm" data-rbs-lock-confirm-yes>确认</button>
                <button type="button" class="rbs-chip-btn" data-rbs-lock-confirm-no>取消</button>
              </div>
            </div>
            <button type="button" class="rbs-icon-btn ${state.imeCollapsed ? "" : "active"}" data-rbs-toggle-ime title="输入栏" aria-label="展开或收起输入栏" aria-expanded="${String(!state.imeCollapsed)}">${KEYBOARD_ICON_SVG}</button>
          </div>
        </div>
        <div class="rbs-notice-bar hidden" data-rbs-notice-bar role="status" aria-live="polite">
          <span class="rbs-notice-text" data-rbs-notice-text></span>
          <button type="button" class="rbs-notice-close" data-rbs-notice-close aria-label="关闭提示">×</button>
        </div>
        <div class="rbs-stage" data-rbs-stage>
          <canvas class="rbs-canvas" data-rbs-canvas></canvas>
          <div class="rbs-ripple-layer" data-rbs-ripple-layer aria-hidden="true"></div>
          <button type="button" class="rbs-zoom-reset hidden" data-rbs-zoom-reset title="还原为 1x 画面">1x 还原</button>
          <div class="rbs-status-overlay hidden" data-rbs-status-overlay role="status" aria-live="polite">
            <div class="rbs-status-panel">
              <div class="rbs-status-title" data-rbs-overlay-title></div>
              <div class="rbs-status-detail hidden" data-rbs-overlay-detail></div>
              <div class="rbs-status-actions" data-rbs-overlay-actions></div>
            </div>
          </div>
        </div>
        <div class="rbs-ime-bar ${state.imeCollapsed ? "is-collapsed" : ""}" data-rbs-ime-bar>
          <div class="rbs-ime-input-row">
            <input type="text" class="rbs-ime-input" data-rbs-ime-input placeholder="输入文本..." enterkeyhint="send" spellcheck="false" />
            <button type="button" class="rbs-ime-send" data-rbs-ime-send>发送</button>
          </div>
          <div class="rbs-ime-keys" role="group" aria-label="快捷按键">
            <button type="button" class="rbs-key-btn" data-rbs-key="Enter" title="发送 Enter 键">Enter</button>
            <button type="button" class="rbs-key-btn" data-rbs-key="Backspace" title="发送退格键">⌫</button>
            <button type="button" class="rbs-key-btn" data-rbs-key="Tab" title="发送 Tab 键">Tab</button>
            <button type="button" class="rbs-key-btn" data-rbs-key="Escape" title="发送 Esc 键">Esc</button>
          </div>
        </div>
      </div>
    `;

    const rootEl = containerEl.querySelector("[data-rbs-root]");
    const connDotEl = containerEl.querySelector("[data-rbs-conn-dot]");
    const statusLabelEl = containerEl.querySelector("[data-rbs-status-label]");
    const softLockNoteEl = containerEl.querySelector("[data-rbs-softlock-note]");
    const inputModeSegEl = containerEl.querySelector("[data-rbs-input-mode-seg]");
    const lockWrapEl = containerEl.querySelector("[data-rbs-lock-wrap]");
    const lockTriggerBtn = containerEl.querySelector("[data-rbs-lock-trigger]");
    const lockConfirmEl = containerEl.querySelector("[data-rbs-lock-confirm]");
    const lockConfirmYesBtn = containerEl.querySelector("[data-rbs-lock-confirm-yes]");
    const lockConfirmNoBtn = containerEl.querySelector("[data-rbs-lock-confirm-no]");
    const toggleImeBtn = containerEl.querySelector("[data-rbs-toggle-ime]");
    const noticeBarEl = containerEl.querySelector("[data-rbs-notice-bar]");
    const noticeTextEl = containerEl.querySelector("[data-rbs-notice-text]");
    const noticeCloseBtn = containerEl.querySelector("[data-rbs-notice-close]");
    const stageEl = containerEl.querySelector("[data-rbs-stage]");
    const canvasEl = containerEl.querySelector("[data-rbs-canvas]");
    const rippleLayerEl = containerEl.querySelector("[data-rbs-ripple-layer]");
    const zoomResetBtn = containerEl.querySelector("[data-rbs-zoom-reset]");
    const statusOverlayEl = containerEl.querySelector("[data-rbs-status-overlay]");
    const statusPanelEl = containerEl.querySelector(".rbs-status-panel");
    const overlayTitleEl = containerEl.querySelector("[data-rbs-overlay-title]");
    const overlayDetailEl = containerEl.querySelector("[data-rbs-overlay-detail]");
    const overlayActionsEl = containerEl.querySelector("[data-rbs-overlay-actions]");
    const imeBarEl = containerEl.querySelector("[data-rbs-ime-bar]");
    const imeInputEl = containerEl.querySelector("[data-rbs-ime-input]");
    const imeSendBtn = containerEl.querySelector("[data-rbs-ime-send]");

    const WS_CONNECTING = WebSocketCtor && typeof WebSocketCtor.CONNECTING === "number" ? WebSocketCtor.CONNECTING : 0;
    const WS_OPEN = WebSocketCtor && typeof WebSocketCtor.OPEN === "number" ? WebSocketCtor.OPEN : 1;

    function isSocketOpen() {
      return Boolean(ws && ws.readyState === WS_OPEN);
    }

    function isSocketConnecting() {
      return Boolean(ws && ws.readyState === WS_CONNECTING);
    }

    function sendJson(payload) {
      if (state.destroyed || !isSocketOpen()) return false;
      try {
        ws.send(JSON.stringify(payload));
        return true;
      } catch {
        return false;
      }
    }

    function sendStartConfig() {
      return sendJson({
        type: "start",
        target: state.target,
        tabId: state.tabId,
        maxWidth: state.maxWidth,
        quality: state.quality,
        inputMode: state.inputMode,
      });
    }

    function applyCanvasTransform() {
      if (!canvasEl) return;
      if (state.scale <= 1.001) {
        state.scale = 1;
        state.panX = 0;
        state.panY = 0;
        canvasEl.style.transform = "";
      } else {
        canvasEl.style.transform = `translate3d(${state.panX.toFixed(2)}px, ${state.panY.toFixed(2)}px, 0) scale(${state.scale.toFixed(4)})`;
      }
      if (zoomResetBtn) {
        const showReset = state.scale > ZOOM_RESET_THRESHOLD;
        zoomResetBtn.classList.toggle("hidden", !showReset);
        if (showReset) {
          zoomResetBtn.textContent = `1x 还原 (${state.scale.toFixed(1)}x)`;
        }
      }
    }

    function resetZoom() {
      state.scale = 1;
      state.panX = 0;
      state.panY = 0;
      applyCanvasTransform();
    }

    function clearInlineNotice() {
      clearTrackedTimeout(noticeTimer);
      noticeTimer = null;
      state.lastNotice = "";
      state.lastNoticeTone = "muted";
      if (noticeBarEl) {
        noticeBarEl.classList.add("hidden");
        noticeBarEl.classList.remove("is-error");
      }
      if (noticeTextEl) noticeTextEl.textContent = "";
    }

    function showInlineNotice(message, { tone = "muted", durationMs = NOTICE_TTL_MS, notify = true } = {}) {
      const text = String(message || "").trim();
      if (!text || state.destroyed) return;
      const isErr = tone === "error";
      state.lastNotice = text;
      state.lastNoticeTone = isErr ? "error" : "muted";
      clearTrackedTimeout(noticeTimer);
      noticeTimer = null;
      if (noticeBarEl) {
        noticeBarEl.classList.remove("hidden");
        noticeBarEl.classList.toggle("is-error", isErr);
      }
      if (noticeTextEl) noticeTextEl.textContent = text;
      if (durationMs > 0) {
        noticeTimer = trackTimeout(() => clearInlineNotice(), durationMs);
      }
      if (notify && typeof opts.onNotice === "function") {
        try {
          opts.onNotice(text, isErr);
        } catch {}
      }
    }

    function emitUiStateChange({ force = false } = {}) {
      if (state.destroyed || typeof opts.onUiStateChange !== "function") return;
      const locked = isScreenLockedNow();
      const sig = `${state.imeCollapsed ? 1 : 0}|${state.inputMode}|${state.displayState.accessibilityGranted ? 1 : 0}|${state.displayState.softLockActive ? 1 : 0}|${locked ? 1 : 0}|${state.status}`;
      if (!force && sig === lastUiStateSig) return;
      lastUiStateSig = sig;
      try {
        opts.onUiStateChange({
          imeCollapsed: state.imeCollapsed,
          inputMode: state.inputMode,
          accessibilityGranted: state.displayState.accessibilityGranted,
          softLockActive: state.displayState.softLockActive,
          screenLocked: locked,
          status: state.status,
        });
      } catch {}
    }

    function clearLockGuards() {
      state.manualLockRequested = false;
      state.autoUnlockFailedForLock = false;
      state.autoUnlockDisabledForLock = false;
      state.autoUnlockError = "";
    }

    function markManualLock() {
      if (state.destroyed) return;
      state.manualLockRequested = true;
      state.autoUnlockFailedForLock = false;
      state.autoUnlockError = "";
    }

    function clearManualLock() {
      if (state.destroyed) return;
      state.manualLockRequested = false;
    }

    function toggleIme(forceOpen) {
      if (state.destroyed) return false;
      const nextOpen = forceOpen === undefined ? state.imeCollapsed : Boolean(forceOpen);
      state.imeCollapsed = !nextOpen;
      if (imeBarEl) imeBarEl.classList.toggle("is-collapsed", state.imeCollapsed);
      if (toggleImeBtn) {
        toggleImeBtn.classList.toggle("active", !state.imeCollapsed);
        toggleImeBtn.setAttribute("aria-expanded", String(!state.imeCollapsed));
      }
      if (!state.imeCollapsed) {
        try {
          imeInputEl?.focus?.();
        } catch {}
      }
      emitUiStateChange();
      return !state.imeCollapsed;
    }

    function setInputMode(mode) {
      if (state.destroyed) return state.inputMode;
      const nextMode = mode === "cgevent" ? "cgevent" : "appkit";
      if (nextMode === "cgevent" && !state.displayState.accessibilityGranted) {
        return state.inputMode;
      }
      if (nextMode === state.inputMode) return state.inputMode;
      state.inputMode = nextMode;
      renderDisplayStateUi();
      if (isSocketOpen()) {
        sendStartConfig();
      }
      emitUiStateChange();
      return state.inputMode;
    }

    function isScreenLockedNow() {
      return Boolean(state.displayState.screenLocked || state.status === "screen_locked");
    }

    function isLockedUseUnlockAvailable() {
      const lu = state.lockedUse;
      if (!lu || lu.enabled !== true) return false;
      if (lu.ready === true) return true;
      return Boolean(lu.nativeConnected === true && lu.pluginInstalled !== false);
    }

    function isAutoUnlockForRemoteBrowserAllowed() {
      if (!isLockedUseUnlockAvailable()) return false;
      const lu = state.lockedUse;
      if (lu.autoUnlockForRemoteBrowser === false) return false;
      if (lu.config && lu.config.autoUnlockForRemoteBrowser === false) return false;
      return true;
    }

    function shouldAutoUnlockForScreenLock() {
      if (state.destroyed || state.paused) return false;
      if (state.status !== "screen_locked") return false;
      if (!isAutoUnlockForRemoteBrowserAllowed()) return false;
      if (state.manualLockRequested) return false;
      if (state.autoUnlockFailedForLock) return false;
      if (state.autoUnlockDisabledForLock) return false;
      if (state.lockedUseUnlocking) return false;
      return true;
    }

    function maybeAutoUnlockForScreenLock() {
      if (!shouldAutoUnlockForScreenLock()) return false;
      void triggerLockedUseUnlock({ auto: true });
      return true;
    }

    function maybeFetchLockedUseStatus() {
      if (state.destroyed || state.lockedUse || state.lockedUseFetchedForLock) return;
      if (win?.WorkbenchLockedUse?.getStatus?.()) {
        state.lockedUse = win.WorkbenchLockedUse.getStatus();
        return;
      }
      if (typeof fetch !== "function") return;
      state.lockedUseFetchedForLock = true;
      fetch("/api/locked-use/status", {
        headers: { "X-Requested-With": "fetch" },
        credentials: "same-origin",
      })
        .then((resp) => (resp?.ok ? resp.json() : null))
        .then((data) => {
          if (state.destroyed || !data?.status) return;
          state.lockedUse = { ...data.status };
          if (state.status === "screen_locked") {
            renderStatusUi();
            maybeAutoUnlockForScreenLock();
          }
        })
        .catch(() => {});
    }

    async function triggerLockedUseUnlock({ auto = false } = {}) {
      if (state.destroyed || state.lockedUseUnlocking) return { ok: false };
      const isAuto = Boolean(auto);
      state.lockedUseUnlocking = true;
      state.autoUnlockError = "";
      renderStatusUi();
      try {
        let data;
        if (typeof win?.WorkbenchLockedUse?.requestUnlock === "function") {
          data = await win.WorkbenchLockedUse.requestUnlock({
            source: "remote_browser",
            reason: isAuto ? "远程画面自动解锁" : "远程画面手动解锁",
            auto: isAuto,
          });
        } else if (typeof fetch === "function") {
          const resp = await fetch("/api/locked-use/unlock", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
            credentials: "same-origin",
            body: JSON.stringify({
              source: "remote_browser",
              reason: isAuto ? "远程画面自动解锁" : "远程画面手动解锁",
              auto: isAuto,
            }),
          });
          data = await resp.json().catch(() => ({}));
          if (!resp.ok || data?.ok === false) {
            data = {
              ok: false,
              code: String(data?.code || ""),
              error: String(data?.error || `HTTP ${resp.status}`),
              status: data?.status || null,
            };
          }
        } else {
          data = { ok: false, error: "当前环境不支持受控解锁请求" };
        }

        if (state.destroyed) return data;
        if (data?.status && typeof data.status === "object") {
          state.lockedUse = { ...data.status };
        }
        if (!data || data.ok === false) {
          const errCode = String(data?.code || "");
          if (errCode === "AUTO_UNLOCK_SUPPRESSED") {
            state.manualLockRequested = true;
            state.autoUnlockFailedForLock = false;
            state.autoUnlockError = "";
            state.lockedUseUnlocking = false;
            renderStatusUi();
            return data;
          }
          if (errCode === "AUTO_UNLOCK_DISABLED") {
            state.autoUnlockDisabledForLock = true;
            state.autoUnlockFailedForLock = false;
            state.autoUnlockError = "";
            state.lockedUseUnlocking = false;
            renderStatusUi();
            return data;
          }
          state.autoUnlockFailedForLock = true;
          state.autoUnlockError = String(data?.error || "请检查插件状态").trim();
          state.lockedUseUnlocking = false;
          renderStatusUi();
          return data || { ok: false };
        }
        state.displayState.screenLocked = false;
        clearLockGuards();
        state.lockedUseUnlocking = false;
        connect();
        return data;
      } catch (err) {
        if (!state.destroyed) {
          state.autoUnlockFailedForLock = true;
          state.autoUnlockError = String(err?.message || err || "网络异常").trim();
        }
        return { ok: false, error: String(err?.message || err) };
      } finally {
        state.lockedUseUnlocking = false;
        if (!state.destroyed) renderStatusUi();
      }
    }

    function renderDisplayStateUi() {
      const locked = isScreenLockedNow();
      if (connDotEl) {
        connDotEl.title = state.displayState.softLockActive && !locked ? "隐私遮罩已开启" : "";
      }
      if (softLockNoteEl) {
        softLockNoteEl.textContent = "";
        softLockNoteEl.classList.add("hidden");
      }
      if (locked && state.lockConfirmOpen) {
        setLockConfirmOpen(false);
      }
      if (lockWrapEl) {
        lockWrapEl.classList.toggle("hidden", locked);
      }
      if (lockTriggerBtn) {
        lockTriggerBtn.disabled = locked;
      }
      if (inputModeSegEl) {
        const showModeSwitch = Boolean(state.displayState.accessibilityGranted);
        inputModeSegEl.classList.toggle("hidden", !showModeSwitch);
        if (!showModeSwitch && state.inputMode !== "appkit") {
          state.inputMode = "appkit";
        }
        inputModeSegEl.querySelectorAll("[data-rbs-input-mode]").forEach((btn) => {
          const mode = btn.getAttribute("data-rbs-input-mode");
          const active = mode === state.inputMode;
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-checked", String(active));
        });
      }
      emitUiStateChange();
    }

    function setLockConfirmOpen(open) {
      state.lockConfirmOpen = Boolean(open);
      clearTrackedTimeout(lockConfirmTimer);
      lockConfirmTimer = null;
      if (lockTriggerBtn) lockTriggerBtn.classList.toggle("hidden", state.lockConfirmOpen);
      if (lockConfirmEl) lockConfirmEl.classList.toggle("hidden", !state.lockConfirmOpen);
      if (state.lockConfirmOpen) {
        lockConfirmTimer = trackTimeout(() => setLockConfirmOpen(false), LOCK_CONFIRM_TTL_MS);
      }
    }

    function renderStatusUi() {
      const isStreaming = state.status === "streaming";
      const desc = isStreaming ? null : describeStageStatus(state.status, state.statusMessage);
      const isScreenLocked = Boolean(desc && desc.key === "screen_locked");
      const isUnlocking = Boolean(isScreenLocked && state.lockedUseUnlocking);
      const isUnlockFailed = Boolean(isScreenLocked && !isUnlocking && state.autoUnlockFailedForLock);
      const canManualUnlock = Boolean(isScreenLocked && !isUnlocking && !isUnlockFailed && isLockedUseUnlockAvailable());

      let displayTitle = desc ? desc.title : "";
      let displayDetail = desc ? desc.detail : "";
      let displayActions = desc ? desc.actions : [];
      if (isUnlocking) {
        displayTitle = "正在解锁...";
        displayDetail = "";
        displayActions = [];
      } else if (isUnlockFailed) {
        displayTitle = "解锁失败";
        displayDetail = state.autoUnlockError || "请检查插件状态";
        displayActions = ["retry", "switch_proxy"];
      } else if (isScreenLocked) {
        displayTitle = "Mac 已锁屏";
        displayDetail = "";
        displayActions = canManualUnlock ? ["unlock", "switch_proxy"] : ["switch_proxy", "retry"];
      }

      if (connDotEl) {
        connDotEl.classList.remove("is-live", "is-error", "is-muted");
        if (isStreaming) {
          connDotEl.classList.add("is-live");
        } else if (isUnlocking) {
          connDotEl.classList.add("is-muted");
        } else {
          connDotEl.classList.add(desc.dotTone === "error" ? "is-error" : "is-muted");
        }
      }
      if (statusLabelEl) {
        const labelText = isStreaming
          ? state.target === "background"
            ? "后台"
            : ""
          : displayTitle;
        statusLabelEl.textContent = labelText;
        statusLabelEl.classList.toggle("hidden", !labelText);
      }
      if (!statusOverlayEl) return;
      if (isStreaming) {
        statusOverlayEl.classList.add("hidden");
        statusOverlayEl.removeAttribute("data-rbs-status");
        statusOverlayEl.removeAttribute("data-rbs-unlock-phase");
        return;
      }

      statusOverlayEl.classList.remove("hidden");
      statusOverlayEl.setAttribute("data-rbs-status", desc.key);
      if (isUnlocking) {
        statusOverlayEl.setAttribute("data-rbs-unlock-phase", "unlocking");
      } else if (isUnlockFailed) {
        statusOverlayEl.setAttribute("data-rbs-unlock-phase", "failed");
      } else {
        statusOverlayEl.removeAttribute("data-rbs-unlock-phase");
      }
      if (overlayTitleEl) overlayTitleEl.textContent = displayTitle;
      if (statusPanelEl) {
        statusPanelEl.classList.toggle("is-compact", isUnlocking);
      }
      if (overlayDetailEl) {
        overlayDetailEl.textContent = displayDetail;
        overlayDetailEl.classList.toggle("hidden", !displayDetail);
      }
      if (overlayActionsEl) {
        const btns = [];
        for (const act of displayActions) {
          if (act === "unlock") {
            btns.push(
              `<button type="button" class="rbs-action-btn is-primary" data-rbs-action="unlock">解锁</button>`,
            );
          } else if (act === "switch_proxy") {
            const isPrimary = isScreenLocked && !isUnlockFailed && !canManualUnlock;
            btns.push(
              `<button type="button" class="rbs-action-btn${isPrimary ? " is-primary" : ""}" data-rbs-action="switch_proxy">网页代理</button>`,
            );
          } else if (act === "retry") {
            const isPrimary = !isScreenLocked || isUnlockFailed;
            const label =
              desc.key === "disconnected_by_host" || desc.key === "idle_timeout" || desc.key === "preempted"
                ? "重连"
                : "重试";
            btns.push(
              `<button type="button" class="rbs-action-btn${isPrimary ? " is-primary" : ""}" data-rbs-action="retry">${escapeHtml(label)}</button>`,
            );
          } else if (act === "resume") {
            btns.push(
              `<button type="button" class="rbs-action-btn is-primary" data-rbs-action="resume">恢复</button>`,
            );
          } else if (act === "relogin") {
            btns.push(
              `<button type="button" class="rbs-action-btn is-primary" data-rbs-action="relogin">登录</button>`,
            );
          }
        }
        overlayActionsEl.innerHTML = btns.join("");
      }
    }

    function setStatus(nextStatus, message = "") {
      const norm = normalizeStatusKey(nextStatus) || "reconnecting";
      const msg = String(message || "").trim();
      const changed = state.status !== norm || state.statusMessage !== msg;
      state.status = norm;
      state.statusMessage = msg;
      if (norm === "screen_locked") {
        maybeFetchLockedUseStatus();
      } else {
        state.lockedUseFetchedForLock = false;
        if (norm === "streaming") {
          clearLockGuards();
        }
      }
      renderDisplayStateUi();
      renderStatusUi();
      if (norm === "screen_locked") {
        maybeAutoUnlockForScreenLock();
      }
      if (changed && typeof opts.onStatusChange === "function") {
        try {
          opts.onStatusChange(norm, msg);
        } catch {}
      }
    }

    function spawnTapRipple(localX, localY) {
      if (!rippleLayerEl || !doc || typeof doc.createElement !== "function") return;
      const dot = doc.createElement("span");
      dot.className = "rbs-tap-ripple";
      dot.style.left = `${Math.round(localX)}px`;
      dot.style.top = `${Math.round(localY)}px`;
      rippleLayerEl.appendChild(dot);
      trackTimeout(() => {
        try {
          dot.remove?.();
        } catch {}
      }, RIPPLE_DURATION_MS + 30);
    }

    function getStageRect() {
      if (!stageEl || typeof stageEl.getBoundingClientRect !== "function") return null;
      return stageEl.getBoundingClientRect();
    }

    function mapEventPoint(clientX, clientY) {
      const rect = getStageRect();
      if (!rect || !state.frameWidth || !state.frameHeight) return null;
      return mapClientPointToNormalized(clientX, clientY, rect, state.frameWidth, state.frameHeight, {
        scale: state.scale,
        panX: state.panX,
        panY: state.panY,
      });
    }

    function flushPendingScroll() {
      clearTrackedTimeout(scrollFlushTimer);
      scrollFlushTimer = null;
      if (!pendingScroll) return;
      const payload = pendingScroll;
      pendingScroll = null;
      if (Math.abs(payload.deltaX) < 0.5 && Math.abs(payload.deltaY) < 0.5) return;
      sendJson({
        type: "scroll",
        nx: Number(payload.nx.toFixed(5)),
        ny: Number(payload.ny.toFixed(5)),
        deltaX: Math.round(payload.deltaX),
        deltaY: Math.round(payload.deltaY),
      });
    }

    function queueScroll(nx, ny, deltaX, deltaY) {
      if (!pendingScroll) {
        pendingScroll = { nx, ny, deltaX: 0, deltaY: 0 };
      }
      pendingScroll.nx = nx;
      pendingScroll.ny = ny;
      pendingScroll.deltaX += deltaX;
      pendingScroll.deltaY += deltaY;
      if (!scrollFlushTimer) {
        scrollFlushTimer = trackTimeout(flushPendingScroll, SCROLL_FLUSH_MS);
      }
    }

    function sendTap(clientX, clientY, { button = "left", clicks = 1 } = {}) {
      const pt = mapEventPoint(clientX, clientY);
      if (!pt) return false;
      const sent = sendJson({
        type: "tap",
        nx: Number(pt.nx.toFixed(5)),
        ny: Number(pt.ny.toFixed(5)),
        button: button === "right" ? "right" : "left",
        clicks: clicks >= 2 ? 2 : 1,
      });
      if (sent) {
        spawnTapRipple(pt.localX, pt.localY);
      }
      return sent;
    }

    function sendInsertText(rawText) {
      const text = String(rawText ?? "");
      if (!text) return false;
      return sendJson({ type: "insert_text", text });
    }

    function sendKey(keyName) {
      const key = String(keyName || "").trim();
      if (!key) return false;
      return sendJson({ type: "key", key });
    }

    function sendNav(action, url = "") {
      let act = String(action || "").trim().toLowerCase();
      if (!act) return false;
      if (act === "navigate") act = "goto";
      const msg = { type: "nav", action: act };
      if (url) msg.url = String(url);
      return sendJson(msg);
    }

    async function sendSoftLock(action = "lock_mac", style = "") {
      const cleanAction = String(action || "lock_mac").trim() || "lock_mac";
      const isLockMac = cleanAction === "lock_mac";
      const prevManualLock = state.manualLockRequested;
      if (isLockMac) {
        markManualLock();
      }
      const restoreManualLockIfNeeded = () => {
        if (isLockMac && !isScreenLockedNow()) {
          state.manualLockRequested = prevManualLock;
        }
      };
      const payload = { type: "soft_lock", action: cleanAction };
      if (style) payload.style = String(style);
      if (sendJson(payload)) {
        return { ok: true, transport: "ws" };
      }
      if (typeof opts.onSoftLockFallback === "function") {
        try {
          const res = await opts.onSoftLockFallback(cleanAction, style);
          if (res && res.ok === false) {
            restoreManualLockIfNeeded();
            const errMsg = String(res.error || "锁定 Mac 失败").trim();
            showInlineNotice(errMsg, { tone: "error", notify: false });
          }
          return res || { ok: true, transport: "fallback" };
        } catch (err) {
          restoreManualLockIfNeeded();
          const errMsg = String(err?.message || err || "锁定 Mac 失败").trim();
          showInlineNotice(`锁定 Mac 失败：${errMsg}`, { tone: "error" });
          return { ok: false, transport: "fallback", error: errMsg };
        }
      }
      if (typeof fetch === "function") {
        try {
          const res = await fetch("/api/native-browser/soft-lock", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
            body: JSON.stringify({ action: cleanAction, ...(style ? { style } : {}) }),
          });
          if (!res.ok) {
            restoreManualLockIfNeeded();
            let errDetail = `HTTP ${res.status}`;
            try {
              const data = await res.json();
              if (data?.error) errDetail = String(data.error);
            } catch {}
            showInlineNotice(`锁定 Mac 失败：${errDetail}`, { tone: "error" });
            return { ok: false, transport: "http", status: res.status, error: errDetail };
          }
          return { ok: true, transport: "http", status: res.status };
        } catch (err) {
          restoreManualLockIfNeeded();
          const errMsg = String(err?.message || err || "网络异常").trim();
          showInlineNotice(`锁定 Mac 失败：${errMsg}`, { tone: "error" });
          return { ok: false, transport: "http", error: errMsg };
        }
      }
      restoreManualLockIfNeeded();
      const unavailableMsg = "当前无法连接 Mac 执行锁定操作";
      showInlineNotice(unavailableMsg, { tone: "error" });
      return { ok: false, transport: "none", error: unavailableMsg };
    }

    function drawImageSourceToCanvas(source, width, height) {
      if (!canvasEl || state.destroyed) return false;
      const w = Math.max(1, Math.round(Number(width) || 0));
      const h = Math.max(1, Math.round(Number(height) || 0));
      if (w <= 0 || h <= 0) return false;

      if (canvasEl.width !== w) canvasEl.width = w;
      if (canvasEl.height !== h) canvasEl.height = h;
      state.frameWidth = w;
      state.frameHeight = h;

      const ctx = typeof canvasEl.getContext === "function" ? canvasEl.getContext("2d") : null;
      if (ctx && typeof ctx.drawImage === "function") {
        ctx.drawImage(source, 0, 0, w, h);
      }
      return true;
    }

    async function decodeAndDrawFrame(frame, expectedSeq) {
      if (state.destroyed || expectedSeq !== connectSeq) return;
      const { meta, jpegBytes } = frame;
      const metaW = Number(meta.width || meta.frameWidth || 0);
      const metaH = Number(meta.height || meta.frameHeight || 0);

      let drawn = false;
      const blob = typeof Blob === "function" ? new Blob([jpegBytes], { type: "image/jpeg" }) : null;
      const createBitmapFn =
        opts.createImageBitmap || (typeof createImageBitmap === "function" ? createImageBitmap : null);
      const urlApi = opts.URL || (typeof URL !== "undefined" ? URL : null);
      const ImageCtor = opts.Image || (typeof Image === "function" ? Image : null);

      if (blob && typeof createBitmapFn === "function") {
        let bitmap = null;
        try {
          bitmap = await createBitmapFn(blob);
          if (!state.destroyed && expectedSeq === connectSeq) {
            const w = metaW > 0 ? metaW : Number(bitmap?.width || 0);
            const h = metaH > 0 ? metaH : Number(bitmap?.height || 0);
            drawn = drawImageSourceToCanvas(bitmap, w, h);
          }
        } catch {
          drawn = false;
        } finally {
          try {
            bitmap?.close?.();
          } catch {}
        }
      } else if (blob && urlApi && typeof urlApi.createObjectURL === "function" && typeof ImageCtor === "function") {
        const objUrl = urlApi.createObjectURL(blob);
        try {
          await new Promise((resolve) => {
            const img = new ImageCtor();
            const cleanup = (ok) => {
              try {
                urlApi.revokeObjectURL?.(objUrl);
              } catch {}
              if (ok && !state.destroyed && expectedSeq === connectSeq) {
                const w = metaW > 0 ? metaW : Number(img.naturalWidth || img.width || 0);
                const h = metaH > 0 ? metaH : Number(img.naturalHeight || img.height || 0);
                drawn = drawImageSourceToCanvas(img, w, h);
              }
              resolve();
            };
            img.onload = () => cleanup(true);
            img.onerror = () => cleanup(false);
            img.src = objUrl;
          });
        } catch {
          try {
            urlApi.revokeObjectURL?.(objUrl);
          } catch {}
        }
      } else if (metaW > 0 && metaH > 0) {
        // Headless test fallback when neither createImageBitmap nor Image exists
        state.frameWidth = metaW;
        state.frameHeight = metaH;
        if (canvasEl) {
          canvasEl.width = metaW;
          canvasEl.height = metaH;
        }
        drawn = true;
      }

      if (state.destroyed || expectedSeq !== connectSeq) return;

      if (drawn) {
        state.hasFrame = true;
        if (state.status !== "streaming" && !state.paused) {
          setStatus("streaming");
        }
      }
      if (meta.seq !== undefined && meta.seq !== null) {
        state.lastSeq = Number(meta.seq) || 0;
        sendJson({ type: "ack", seq: meta.seq });
      }
      if (typeof opts.onFrameMeta === "function") {
        try {
          opts.onFrameMeta(meta);
        } catch {}
      }
    }

    function enqueueBinaryFrame(rawBuffer, expectedSeq) {
      if (state.destroyed || expectedSeq !== connectSeq) return;
      const parsed = parseBinaryFrame(rawBuffer);
      if (!parsed) return;
      if (decodingInFlight) {
        pendingFrame = parsed;
        return;
      }
      decodingInFlight = true;
      const pump = async (first) => {
        let cur = first;
        try {
          while (cur && !state.destroyed && expectedSeq === connectSeq) {
            await decodeAndDrawFrame(cur, expectedSeq);
            cur = pendingFrame;
            pendingFrame = null;
          }
        } finally {
          decodingInFlight = false;
        }
      };
      void pump(parsed);
    }

    function handleServerJson(msg) {
      if (!msg || typeof msg !== "object" || state.destroyed) return;
      const type = String(msg.type || "").trim().toLowerCase();

      // Update displayState whenever server sends display metadata
      const rawDisplay = msg.nativeDisplayState || msg.displayState || (type === "display_state" || type === "soft_lock_state" ? msg : null);
      if (rawDisplay && typeof rawDisplay === "object") {
        state.displayState = normalizeDisplayState({ ...state.displayState, ...rawDisplay });
        renderDisplayStateUi();
      }
      if (msg.accessibilityGranted !== undefined) {
        state.displayState.accessibilityGranted = Boolean(msg.accessibilityGranted);
        renderDisplayStateUi();
      }
      if (msg.softLockActive !== undefined) {
        state.displayState.softLockActive = Boolean(msg.softLockActive);
        if (msg.softLockStyle !== undefined) {
          state.displayState.softLockStyle = String(msg.softLockStyle || "");
        }
        renderDisplayStateUi();
      } else if ((type === "soft_lock" || type === "soft_lock_state") && msg.active !== undefined) {
        state.displayState.softLockActive = Boolean(msg.active);
        if (msg.style !== undefined) {
          state.displayState.softLockStyle = String(msg.style || "");
        }
        renderDisplayStateUi();
      }

      if (msg.inputMode === "appkit" || msg.inputMode === "cgevent") {
        state.inputMode = msg.inputMode;
        renderDisplayStateUi();
      }
      if (type === "status" || type === "error" || type === "state") {
        const rawCode = String(msg.state || msg.status || msg.reason || msg.code || "")
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "_");
        if (rawCode === "accessibility_required") {
          state.displayState.accessibilityGranted = false;
          state.inputMode = "appkit";
          renderDisplayStateUi();
          showInlineNotice(
            msg.message || msg.detail || "未授予 macOS 辅助功能权限，已自动回退标准点击模式",
            { tone: "muted" },
          );
          return;
        }
        const statusKey = normalizeStatusKey(rawCode);
        if (statusKey) {
          setStatus(statusKey, msg.message || msg.detail || "");
          return;
        }
        if (type === "error" || rawCode === "error" || msg.error) {
          const errText = String(msg.message || msg.error || msg.detail || "远程操作失败").trim();
          if (errText) {
            showInlineNotice(errText, { tone: "error" });
          }
        }
        return;
      }

      if (type === "preempted" || type === "idle_timeout" || type === "session_revoked" || type === "disconnected" || type === "closed") {
        const fallbackKey = type === "disconnected" || type === "closed" ? "disconnected_by_host" : type;
        const statusKey = normalizeStatusKey(msg.reason || msg.state || msg.code || fallbackKey) || fallbackKey;
        setStatus(statusKey, msg.message || "");
        return;
      }

      if (type === "nav_state" || type === "meta") {
        if (typeof opts.onFrameMeta === "function") {
          try {
            opts.onFrameMeta(msg);
          } catch {}
        }
        return;
      }

      if (type === "display_state") {
        if (TERMINAL_SESSION_ENDED.has(state.status) || (state.manualClose && !ws)) {
          return;
        }
        const blocking = deriveDisplayBlockingStatus(state.displayState, state.streamConnected);
        if (blocking) {
          setStatus(blocking);
        } else if (state.hasFrame && !state.paused && DISPLAY_BLOCKING_STATUSES.has(state.status)) {
          setStatus("streaming");
        }
      }
    }

    function clearSocket({ closeCode = 1000, closeReason = "client_close", markManual = true } = {}) {
      clearTrackedTimeout(reconnectTimer);
      reconnectTimer = null;
      if (markManual) state.manualClose = true;
      const prev = ws;
      ws = null;
      pendingFrame = null;
      if (prev) {
        prev.onopen = null;
        prev.onmessage = null;
        prev.onerror = null;
        prev.onclose = null;
        try {
          prev.close(closeCode, closeReason);
        } catch {}
      }
    }

    function scheduleReconnect() {
      if (state.destroyed || state.manualClose || state.paused) return;
      if (TERMINAL_NO_AUTO_RECONNECT.has(state.status)) return;
      if (state.reconnectAttempt >= MAX_AUTO_RECONNECTS) {
        setStatus("native_offline");
        return;
      }
      const delay = RECONNECT_BASE_MS * Math.pow(2, state.reconnectAttempt);
      state.reconnectAttempt++;
      setStatus("reconnecting");
      clearTrackedTimeout(reconnectTimer);
      reconnectTimer = trackTimeout(() => {
        reconnectTimer = null;
        if (!state.destroyed && !state.paused && !state.manualClose) {
          connect({ preserveAttempts: true });
        }
      }, delay);
    }

    function connect({ preserveAttempts = false, userInitiated = false } = {}) {
      if (state.destroyed) return false;
      clearTrackedTimeout(pauseCloseTimer);
      pauseCloseTimer = null;
      clearSocket({ markManual: true });

      if (!preserveAttempts) {
        state.reconnectAttempt = 0;
      }
      if (userInitiated) {
        clearLockGuards();
        state.lockedUseFetchedForLock = false;
      }
      state.manualClose = false;
      state.paused = false;

      const blocking = deriveDisplayBlockingStatus(state.displayState, state.streamConnected);
      if (blocking) {
        setStatus(blocking);
        if (blocking === "screen_locked" && state.lockedUseUnlocking) {
          return true;
        }
      } else {
        setStatus(state.hasFrame ? "reconnecting" : "connecting");
      }

      if (typeof WebSocketCtor !== "function" || !state.chatId) {
        setStatus("native_offline", "当前环境不支持 WebSocket 实时推流");
        return false;
      }

      const seq = ++connectSeq;
      const url = buildStreamWsUrl({
        chatId: state.chatId,
        target: state.target,
        tabId: state.tabId,
        locationObj: opts.location || (win ? win.location : null),
      });

      let socket;
      try {
        socket = new WebSocketCtor(url);
      } catch (err) {
        setStatus("native_offline", err?.message || "");
        return false;
      }
      socket.binaryType = "arraybuffer";
      ws = socket;

      socket.onopen = () => {
        if (state.destroyed || ws !== socket || seq !== connectSeq) return;
        state.reconnectAttempt = 0;
        sendStartConfig();
        if (doc && doc.visibilityState === "hidden") {
          pause();
        }
      };

      socket.onmessage = (ev) => {
        if (state.destroyed || ws !== socket || seq !== connectSeq) return;
        const data = ev?.data;
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
          enqueueBinaryFrame(data, seq);
        } else if (typeof Blob !== "undefined" && data instanceof Blob && typeof data.arrayBuffer === "function") {
          data.arrayBuffer().then((ab) => enqueueBinaryFrame(ab, seq)).catch(() => {});
        } else if (typeof data === "string") {
          try {
            handleServerJson(JSON.parse(data));
          } catch {}
        }
      };

      socket.onerror = () => {
        // Wait for onclose to decide terminal status vs backoff reconnect
      };

      socket.onclose = (ev) => {
        if (state.destroyed || ws !== socket || seq !== connectSeq) return;
        ws = null;
        if (state.manualClose || state.paused) return;
        const codeKey = WS_CLOSE_CODE_TO_STATUS[Number(ev?.code)] || "";
        const reasonKey = normalizeStatusKey(ev?.reason) || codeKey;
        if (reasonKey && reasonKey !== "streaming") {
          setStatus(reasonKey);
          return;
        }
        if (TERMINAL_NO_AUTO_RECONNECT.has(state.status)) {
          renderStatusUi();
          return;
        }
        scheduleReconnect();
      };

      return true;
    }

    function pause({ closeAfterMs = 0 } = {}) {
      if (state.destroyed) return;
      clearTrackedTimeout(reconnectTimer);
      reconnectTimer = null;
      if (!state.paused) {
        state.paused = true;
        sendJson({ type: "pause" });
      }
      if (closeAfterMs > 0 && !pauseCloseTimer) {
        pauseCloseTimer = trackTimeout(() => {
          pauseCloseTimer = null;
          if (state.paused && !state.destroyed) {
            clearSocket({ closeReason: "paused_timeout", markManual: true });
          }
        }, closeAfterMs);
      }
    }

    function resume() {
      if (state.destroyed) return;
      clearTrackedTimeout(pauseCloseTimer);
      pauseCloseTimer = null;
      if (doc && doc.visibilityState === "hidden") return;
      const wasPaused = state.paused;
      state.paused = false;
      if (TERMINAL_SESSION_ENDED.has(state.status)) {
        return;
      }
      if (isSocketOpen()) {
        if (wasPaused) {
          sendJson({ type: "resume" });
          if (state.status === "paused" && state.hasFrame) {
            setStatus("streaming");
          }
        }
      } else if (!isSocketConnecting() && !state.lockedUseUnlocking) {
        connect();
      }
    }

    function updateTarget({ chatId, target, tabId } = {}) {
      if (state.destroyed) return false;
      const nextChatId = chatId !== undefined ? String(chatId || "").trim() : state.chatId;
      const nextTarget =
        target !== undefined ? (String(target || "").trim() === "background" ? "background" : "foreground") : state.target;
      const nextTabId = tabId !== undefined ? String(tabId || "").trim() : state.tabId;

      if (nextChatId === state.chatId && nextTarget === state.target && nextTabId === state.tabId) {
        if (!ws && !state.paused && !TERMINAL_NO_AUTO_RECONNECT.has(state.status)) {
          connect();
        }
        return false;
      }

      state.chatId = nextChatId;
      state.target = nextTarget;
      state.tabId = nextTabId;
      state.hasFrame = false;
      state.lockedUseFetchedForLock = false;
      resetZoom();
      connect();
      return true;
    }

    function updateDisplayState(nextDisplayState, { streamConnected } = {}) {
      if (state.destroyed) return;
      if (nextDisplayState && typeof nextDisplayState === "object") {
        state.displayState = normalizeDisplayState({ ...state.displayState, ...nextDisplayState });
      }
      if (streamConnected !== undefined) {
        state.streamConnected = Boolean(streamConnected);
      }
      renderDisplayStateUi();

      // Terminal ended sessions or manually closed idle viewers must NEVER be overwritten or auto-reconnected
      if (TERMINAL_SESSION_ENDED.has(state.status) || (state.manualClose && !ws)) {
        return;
      }

      const blocking = deriveDisplayBlockingStatus(state.displayState, state.streamConnected);
      if (blocking) {
        setStatus(blocking);
        return;
      }

      // Recovered from Mac lock/sleep/minimize/offline -> auto-resume or reconnect
      if (!state.paused && DISPLAY_BLOCKING_STATUSES.has(state.status)) {
        if (!state.displayState.screenLocked) {
          clearLockGuards();
        }
        if (isSocketOpen()) {
          sendStartConfig();
          setStatus(state.hasFrame ? "streaming" : "connecting");
        } else {
          connect();
        }
      }
    }

    // ==================== Event Listeners ====================

    const listeners = [];
    function listen(target, type, handler, listenerOpts) {
      if (!target || typeof target.addEventListener !== "function") return;
      target.addEventListener(type, handler, listenerOpts);
      listeners.push({ target, type, handler, listenerOpts });
    }

    // Subscribe to Locked Use status updates when panel singleton is mounted
    let unsubLockedUse = null;
    if (typeof win?.WorkbenchLockedUse?.onStatusChange === "function") {
      unsubLockedUse = win.WorkbenchLockedUse.onStatusChange((nextLu) => {
        if (state.destroyed) return;
        const prevAllowed = isAutoUnlockForRemoteBrowserAllowed();
        state.lockedUse = nextLu && typeof nextLu === "object" ? { ...nextLu } : null;
        if (!prevAllowed && isAutoUnlockForRemoteBrowserAllowed()) {
          state.autoUnlockDisabledForLock = false;
        }
        if (state.status === "screen_locked") {
          renderStatusUi();
          maybeAutoUnlockForScreenLock();
        }
      });
    }

    // Visibility auto pause / resume
    if (doc) {
      listen(doc, "visibilitychange", () => {
        if (state.destroyed) return;
        if (doc.visibilityState === "hidden") {
          pause();
        } else if (doc.visibilityState === "visible") {
          if (typeof opts.canAutoResume === "function" && !opts.canAutoResume()) return;
          resume();
        }
      });
    }

    // Topbar controls
    if (inputModeSegEl) {
      listen(inputModeSegEl, "click", (ev) => {
        const btn = ev?.target?.closest?.("[data-rbs-input-mode]");
        if (!btn) return;
        setInputMode(btn.getAttribute("data-rbs-input-mode"));
      });
    }

    if (lockTriggerBtn) {
      listen(lockTriggerBtn, "click", (ev) => {
        ev?.stopPropagation?.();
        setLockConfirmOpen(true);
      });
    }
    if (lockConfirmNoBtn) {
      listen(lockConfirmNoBtn, "click", (ev) => {
        ev?.stopPropagation?.();
        setLockConfirmOpen(false);
      });
    }
    if (lockConfirmYesBtn) {
      listen(lockConfirmYesBtn, "click", (ev) => {
        ev?.stopPropagation?.();
        setLockConfirmOpen(false);
        sendSoftLock("lock_mac").catch(() => {});
      });
    }

    if (noticeCloseBtn) {
      listen(noticeCloseBtn, "click", (ev) => {
        ev?.stopPropagation?.();
        clearInlineNotice();
      });
    }

    if (toggleImeBtn && imeBarEl) {
      listen(toggleImeBtn, "click", () => {
        toggleIme();
      });
    }

    if (zoomResetBtn) {
      listen(zoomResetBtn, "click", (ev) => {
        ev?.stopPropagation?.();
        resetZoom();
      });
    }

    if (overlayActionsEl) {
      listen(overlayActionsEl, "click", (ev) => {
        const btn = ev?.target?.closest?.("[data-rbs-action]");
        if (!btn) return;
        const act = btn.getAttribute("data-rbs-action");
        if (act === "unlock" || act === "locked_use_unlock") {
          clearLockGuards();
          void triggerLockedUseUnlock({ auto: false });
        } else if (act === "switch_proxy") {
          opts.onSwitchToProxy?.();
        } else if (act === "retry") {
          if (state.status === "screen_locked" && isLockedUseUnlockAvailable()) {
            clearLockGuards();
            void triggerLockedUseUnlock({ auto: false });
          } else {
            connect({ userInitiated: true });
          }
        } else if (act === "resume") {
          resume();
        } else if (act === "relogin") {
          if (typeof opts.onSessionRevoked === "function") {
            opts.onSessionRevoked();
          } else {
            try {
              win?.location?.reload?.();
            } catch {}
          }
        }
      });
    }

    // IME input & functional keys
    function submitImeInput() {
      if (!imeInputEl) return;
      const val = String(imeInputEl.value || "");
      if (!val) return;
      if (sendInsertText(val)) {
        imeInputEl.value = "";
      }
    }

    if (imeSendBtn) {
      listen(imeSendBtn, "click", () => submitImeInput());
    }
    if (imeInputEl) {
      listen(imeInputEl, "keydown", (ev) => {
        if (ev?.isComposing || ev?.keyCode === 229) return;
        if (ev?.key === "Enter") {
          ev.preventDefault?.();
          if (String(imeInputEl.value || "").length > 0) {
            submitImeInput();
          } else {
            sendKey("Enter");
          }
        }
      });
    }
    if (imeBarEl) {
      listen(imeBarEl, "click", (ev) => {
        const btn = ev?.target?.closest?.("[data-rbs-key]");
        if (!btn) return;
        const key = btn.getAttribute("data-rbs-key");
        if (key) sendKey(key);
      });
    }

    // ==================== Touch & Mouse Gestures on Stage ====================

    function isInteractiveOverlayTarget(target) {
      if (!target || typeof target.closest !== "function") return false;
      return Boolean(target.closest("[data-rbs-zoom-reset], [data-rbs-status-overlay]"));
    }

    if (stageEl) {
      listen(
        stageEl,
        "touchstart",
        (ev) => {
          if (isInteractiveOverlayTarget(ev?.target)) return;
          const touches = ev?.touches;
          if (!touches || touches.length === 0) return;
          lastTouchAt = Date.now();
          if (state.lockConfirmOpen) setLockConfirmOpen(false);
          ev.preventDefault?.();

          if (touches.length === 1) {
            const t = touches[0];
            touchState = {
              mode: "pending",
              startX: t.clientX,
              startY: t.clientY,
              lastX: t.clientX,
              lastY: t.clientY,
              startTime: Date.now(),
              moved: false,
            };
          } else if (touches.length >= 2) {
            const t0 = touches[0];
            const t1 = touches[1];
            const rect = getStageRect();
            const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
            const midClientX = (t0.clientX + t1.clientX) / 2;
            const midClientY = (t0.clientY + t1.clientY) / 2;
            touchState = {
              mode: "pinch",
              startDist: dist,
              startMidLocalX: rect ? midClientX - rect.left : midClientX,
              startMidLocalY: rect ? midClientY - rect.top : midClientY,
              startScale: state.scale,
              startPanX: state.panX,
              startPanY: state.panY,
              moved: true,
            };
          }
        },
        { passive: false },
      );

      listen(
        stageEl,
        "touchmove",
        (ev) => {
          if (!touchState) return;
          const touches = ev?.touches;
          if (!touches || touches.length === 0) return;
          lastTouchAt = Date.now();
          ev.preventDefault?.();

          if (touches.length >= 2) {
            const t0 = touches[0];
            const t1 = touches[1];
            const rect = getStageRect();
            if (!rect) return;
            const curDist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
            const curMidLocalX = (t0.clientX + t1.clientX) / 2 - rect.left;
            const curMidLocalY = (t0.clientY + t1.clientY) / 2 - rect.top;

            if (touchState.mode !== "pinch") {
              touchState = {
                mode: "pinch",
                startDist: curDist,
                startMidLocalX: curMidLocalX,
                startMidLocalY: curMidLocalY,
                startScale: state.scale,
                startPanX: state.panX,
                startPanY: state.panY,
                moved: true,
              };
              return;
            }

            const nextScale = clamp(touchState.startScale * (curDist / touchState.startDist), MIN_SCALE, MAX_SCALE);
            const cx = rect.width / 2;
            const cy = rect.height / 2;
            const ratio = nextScale / touchState.startScale;
            const rawPanX = curMidLocalX - cx - (touchState.startMidLocalX - cx - touchState.startPanX) * ratio;
            const rawPanY = curMidLocalY - cy - (touchState.startMidLocalY - cy - touchState.startPanY) * ratio;
            const clamped = clampPan(rawPanX, rawPanY, nextScale, rect, state.frameWidth, state.frameHeight);
            state.scale = nextScale;
            state.panX = clamped.panX;
            state.panY = clamped.panY;
            applyCanvasTransform();
            return;
          }

          if (touchState.mode === "pinch" || touchState.mode === "pinch_cooldown") {
            touchState.mode = "pinch_cooldown";
            return;
          }

          const t = touches[0];
          const totalDist = Math.hypot(t.clientX - touchState.startX, t.clientY - touchState.startY);
          if (totalDist > TAP_SLOP_PX) {
            touchState.moved = true;
          }
          const dx = t.clientX - touchState.lastX;
          const dy = t.clientY - touchState.lastY;
          touchState.lastX = t.clientX;
          touchState.lastY = t.clientY;

          if (!touchState.moved) return;

          if (state.scale > ZOOM_RESET_THRESHOLD) {
            touchState.mode = "pan";
            const rect = getStageRect();
            if (rect) {
              const clamped = clampPan(state.panX + dx, state.panY + dy, state.scale, rect, state.frameWidth, state.frameHeight);
              state.panX = clamped.panX;
              state.panY = clamped.panY;
              applyCanvasTransform();
            }
          } else {
            touchState.mode = "scroll";
            const pt = mapEventPoint(t.clientX, t.clientY);
            if (pt) {
              // Natural touch drag: finger up (dy < 0) scrolls page down (+deltaY)
              queueScroll(pt.nx, pt.ny, -dx, -dy);
            }
          }
        },
        { passive: false },
      );

      const onTouchEndOrCancel = (ev) => {
        if (!touchState) return;
        lastTouchAt = Date.now();
        const remaining = ev?.touches?.length || 0;
        if (remaining > 0) {
          if (touchState.mode === "pinch") {
            touchState.mode = "pinch_cooldown";
          }
          return;
        }
        const finished = touchState;
        touchState = null;
        if (finished.mode === "scroll") {
          flushPendingScroll();
          return;
        }
        if (
          ev?.type === "touchend" &&
          finished.mode === "pending" &&
          !finished.moved &&
          Date.now() - finished.startTime <= TAP_MAX_DURATION_MS
        ) {
          sendTap(finished.startX, finished.startY, { button: "left", clicks: 1 });
        }
      };

      listen(stageEl, "touchend", onTouchEndOrCancel, { passive: true });
      listen(stageEl, "touchcancel", onTouchEndOrCancel, { passive: true });

      // Desktop mouse interactions
      listen(stageEl, "mousedown", (ev) => {
        if (Date.now() - lastTouchAt < TOUCH_MOUSE_GUARD_MS) return;
        if (isInteractiveOverlayTarget(ev?.target)) return;
        if (ev?.button !== 0) return;
        if (state.lockConfirmOpen) setLockConfirmOpen(false);
        mouseDrag = {
          startX: ev.clientX,
          startY: ev.clientY,
          lastX: ev.clientX,
          lastY: ev.clientY,
          moved: false,
        };
      });

      listen(stageEl, "mousemove", (ev) => {
        if (!mouseDrag) return;
        if (state.scale <= ZOOM_RESET_THRESHOLD) return;
        const dx = ev.clientX - mouseDrag.lastX;
        const dy = ev.clientY - mouseDrag.lastY;
        mouseDrag.lastX = ev.clientX;
        mouseDrag.lastY = ev.clientY;
        if (Math.hypot(ev.clientX - mouseDrag.startX, ev.clientY - mouseDrag.startY) > 4) {
          mouseDrag.moved = true;
        }
        if (!mouseDrag.moved) return;
        const rect = getStageRect();
        if (rect) {
          const clamped = clampPan(state.panX + dx, state.panY + dy, state.scale, rect, state.frameWidth, state.frameHeight);
          state.panX = clamped.panX;
          state.panY = clamped.panY;
          applyCanvasTransform();
        }
      });

      listen(stageEl, "mouseup", (ev) => {
        if (Date.now() - lastTouchAt < TOUCH_MOUSE_GUARD_MS) return;
        if (!mouseDrag || ev?.button !== 0) {
          mouseDrag = null;
          return;
        }
        const drag = mouseDrag;
        mouseDrag = null;
        if (drag.moved) return;

        const now = Date.now();
        const isDbl =
          now - lastClick.time <= DOUBLE_CLICK_WINDOW_MS &&
          Math.hypot(ev.clientX - lastClick.x, ev.clientY - lastClick.y) <= DOUBLE_CLICK_SLOP_PX;
        lastClick = isDbl ? { time: 0, x: 0, y: 0 } : { time: now, x: ev.clientX, y: ev.clientY };
        sendTap(ev.clientX, ev.clientY, { button: "left", clicks: isDbl ? 2 : 1 });
      });

      listen(stageEl, "contextmenu", (ev) => {
        if (isInteractiveOverlayTarget(ev?.target)) return;
        ev.preventDefault?.();
        sendTap(ev.clientX, ev.clientY, { button: "right", clicks: 1 });
      });

      listen(
        stageEl,
        "wheel",
        (ev) => {
          if (isInteractiveOverlayTarget(ev?.target)) return;
          ev.preventDefault?.();
          const rect = getStageRect();
          if (!rect) return;

          if (ev.ctrlKey) {
            const factor = Math.exp(-ev.deltaY * 0.01);
            const nextScale = clamp(state.scale * factor, MIN_SCALE, MAX_SCALE);
            const localX = ev.clientX - rect.left;
            const localY = ev.clientY - rect.top;
            const cx = rect.width / 2;
            const cy = rect.height / 2;
            const ratio = nextScale / state.scale;
            const rawPanX = localX - cx - (localX - cx - state.panX) * ratio;
            const rawPanY = localY - cy - (localY - cy - state.panY) * ratio;
            const clamped = clampPan(rawPanX, rawPanY, nextScale, rect, state.frameWidth, state.frameHeight);
            state.scale = nextScale;
            state.panX = clamped.panX;
            state.panY = clamped.panY;
            applyCanvasTransform();
            return;
          }

          const pt = mapEventPoint(ev.clientX, ev.clientY);
          if (!pt) return;
          const mult = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 120 : 1;
          queueScroll(pt.nx, pt.ny, (Number(ev.deltaX) || 0) * mult, (Number(ev.deltaY) || 0) * mult);
        },
        { passive: false },
      );
    }

    function destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      clearSocket({ closeReason: "stage_destroyed", markManual: true });
      for (const id of [...activeTimers]) {
        clearTimeout(id);
      }
      activeTimers.clear();
      reconnectTimer = null;
      pauseCloseTimer = null;
      lockConfirmTimer = null;
      noticeTimer = null;
      scrollFlushTimer = null;
      pendingScroll = null;
      pendingFrame = null;

      for (const item of listeners) {
        try {
          item.target.removeEventListener(item.type, item.handler, item.listenerOpts);
        } catch {}
      }
      listeners.length = 0;
      if (typeof unsubLockedUse === "function") {
        try {
          unsubLockedUse();
        } catch {}
        unsubLockedUse = null;
      }
      try {
        if (rootEl?.parentNode === containerEl) {
          containerEl.removeChild(rootEl);
        } else {
          containerEl.innerHTML = "";
        }
      } catch {}
    }

    // Initial render & optional auto-connect
    renderDisplayStateUi();
    renderStatusUi();
    applyCanvasTransform();

    if (opts.autoConnect !== false) {
      connect();
    }

    function updateLockedUseStatus(nextLockedUse) {
      if (state.destroyed) return;
      const prevAllowed = isAutoUnlockForRemoteBrowserAllowed();
      state.lockedUse = nextLockedUse && typeof nextLockedUse === "object" ? { ...nextLockedUse } : null;
      if (!prevAllowed && isAutoUnlockForRemoteBrowserAllowed()) {
        state.autoUnlockDisabledForLock = false;
      }
      if (state.status === "screen_locked") {
        renderStatusUi();
        maybeAutoUnlockForScreenLock();
      }
    }

    return {
      connect,
      pause,
      resume,
      destroy,
      resetZoom,
      toggleIme,
      setInputMode,
      markManualLock,
      clearManualLock,
      sendNav,
      sendInsertText,
      sendKey,
      sendSoftLock,
      updateTarget,
      updateDisplayState,
      updateLockedUseStatus,
      setStatus,
      getState: () => ({
        chatId: state.chatId,
        target: state.target,
        tabId: state.tabId,
        status: state.status,
        statusMessage: state.statusMessage,
        lastNotice: state.lastNotice,
        lastNoticeTone: state.lastNoticeTone,
        scale: state.scale,
        panX: state.panX,
        panY: state.panY,
        frameWidth: state.frameWidth,
        frameHeight: state.frameHeight,
        hasFrame: state.hasFrame,
        inputMode: state.inputMode,
        paused: state.paused,
        connected: isSocketOpen(),
        compactChrome: state.compactChrome,
        imeCollapsed: state.imeCollapsed,
        lockedUseUnlocking: state.lockedUseUnlocking,
        manualLockRequested: state.manualLockRequested,
        autoUnlockFailedForLock: state.autoUnlockFailedForLock,
        autoUnlockDisabledForLock: state.autoUnlockDisabledForLock,
        autoUnlockError: state.autoUnlockError,
        destroyed: state.destroyed,
        displayState: { ...state.displayState },
      }),
      _internal: {
        setTransform(scale, panX = 0, panY = 0) {
          state.scale = clamp(Number(scale) || 1, MIN_SCALE, MAX_SCALE);
          state.panX = Number(panX) || 0;
          state.panY = Number(panY) || 0;
          applyCanvasTransform();
        },
        setFrameSize(w, h) {
          state.frameWidth = Number(w) || 0;
          state.frameHeight = Number(h) || 0;
        },
        handleServerJson,
      },
    };
  }

  return {
    create,
    parseBinaryFrame,
    computeContainDrawRect,
    clampPan,
    mapClientPointToNormalized,
    buildStreamWsUrl,
    describeStageStatus,
    normalizeStatusKey,
    normalizeDisplayState,
    STATUS_MAP,
  };
});
