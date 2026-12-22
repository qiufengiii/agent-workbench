/* ==========================================================================
   Agent Workbench — PWA Service Worker & Web Push Settings Module
   Zero-dependency Vanilla JS (UMD + window.WorkbenchPwaPush)
   Calm Monochrome · Light & Dark Themes · iOS Home Screen Friendly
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
    window.WorkbenchPwaPush = api;
  }
  if (root && typeof root === "object" && root !== (typeof window !== "undefined" ? window : null)) {
    root.WorkbenchPwaPush = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SW_URL = "/sw.js";
  const SW_SCOPE = "/";
  const NOTICE_TTL_MS = 3800;
  const SUB_ID_STORAGE_KEY = "workbench_web_push_sub_id";

  let deps = {
    mountEl: null,
    api: null,
    showToast: null,
    onNavigateChat: null,
    onOpenInbox: null,
  };

  const state = {
    initialized: false,
    loadedOnce: false,
    loading: false,
    subscribing: false,
    unsubscribing: false,
    testing: false,
    removingKey: "",
    swRegistered: false,
    swError: "",
    config: {
      enabled: false,
      publicKey: "",
    },
    subscriptions: [],
    currentEndpoint: "",
    currentSubId: readStoredSubId(),
    error: "",
    notice: "",
  };

  function readStoredSubId() {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        return String(window.localStorage.getItem(SUB_ID_STORAGE_KEY) || "").trim();
      }
    } catch {}
    return "";
  }

  function writeStoredSubId(id) {
    const clean = String(id || "").trim();
    state.currentSubId = clean;
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        if (clean) window.localStorage.setItem(SUB_ID_STORAGE_KEY, clean);
        else window.localStorage.removeItem(SUB_ID_STORAGE_KEY);
      }
    } catch {}
  }

  let domListenersBound = false;
  let swListenerBound = false;
  let swRegisterPromise = null;
  let noticeTimer = null;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isLoopbackHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  }

  function detectEnvironment() {
    const hasWindow = typeof window !== "undefined" && window !== null;
    const hasNavigator = typeof navigator !== "undefined" && navigator !== null;
    const loc = hasWindow && window.location ? window.location : null;
    const ua = hasNavigator ? String(navigator.userAgent || "") : "";
    const maxTouchPoints = hasNavigator ? Number(navigator.maxTouchPoints || 0) : 0;

    const protocol = loc ? String(loc.protocol || "").toLowerCase() : "";
    const hostname = loc ? String(loc.hostname || "") : "";
    const isHttps = protocol === "https:";
    const loopback = isLoopbackHost(hostname);
    const isSecureContext = hasWindow
      ? typeof window.isSecureContext === "boolean"
        ? window.isSecureContext
        : isHttps || loopback
      : false;

    const isIos = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1);
    const isAndroid = /Android/i.test(ua);
    const isMobile = isIos || isAndroid || /Mobile/i.test(ua);

    let isStandalone = false;
    if (hasNavigator && navigator.standalone === true) {
      isStandalone = true;
    } else if (hasWindow && typeof window.matchMedia === "function") {
      try {
        isStandalone = Boolean(window.matchMedia("(display-mode: standalone)").matches);
      } catch {}
    }

    const isIosBrowser = isIos && !isStandalone;
    const hasServiceWorker = hasNavigator && "serviceWorker" in navigator && Boolean(navigator.serviceWorker);
    const hasPushManager = hasWindow && "PushManager" in window;
    const hasNotification = hasWindow && "Notification" in window;
    const permission = hasNotification ? String(window.Notification.permission || "default") : "unsupported";
    const supported = isSecureContext && hasServiceWorker && hasPushManager && hasNotification;
    const canSubscribe = supported && permission !== "denied" && !isIosBrowser;

    return {
      isHttps,
      isLoopback: loopback,
      isSecureContext,
      needsHttps: !isSecureContext,
      isIos,
      isAndroid,
      isMobile,
      isStandalone,
      isIosBrowser,
      hasServiceWorker,
      hasPushManager,
      hasNotification,
      permission,
      supported,
      canSubscribe,
    };
  }

  function inferDeviceName() {
    const env = detectEnvironment();
    const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "";
    let platform = "桌面浏览器";
    if (/iPhone/i.test(ua)) platform = "iPhone";
    else if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && Number(navigator?.maxTouchPoints || 0) > 1)) platform = "iPad";
    else if (/Android/i.test(ua)) platform = "Android";
    else if (/Macintosh/i.test(ua)) platform = "Mac";
    else if (/Windows/i.test(ua)) platform = "Windows";
    else if (/Linux/i.test(ua)) platform = "Linux";

    let browser = "";
    if (env.isStandalone) browser = "PWA";
    else if (/Edg\//i.test(ua)) browser = "Edge";
    else if (/CriOS|Chrome\//i.test(ua)) browser = "Chrome";
    else if (/FxiOS|Firefox\//i.test(ua)) browser = "Firefox";
    else if (/Safari\//i.test(ua)) browser = "Safari";

    return browser ? `${platform} · ${browser}` : platform;
  }

  function extractHost(endpoint) {
    const raw = String(endpoint || "").trim();
    if (!raw) return "";
    try {
      return new URL(raw).host || raw;
    } catch {
      return raw;
    }
  }

  function normalizeSubscription(raw) {
    if (!raw || typeof raw !== "object") return null;
    const endpoint = String(raw.endpoint || "").trim();
    const id = String(raw.id || "").trim();
    const deviceName =
      String(raw.deviceLabel || raw.deviceName || raw.label || raw.name || "").trim() || "未命名设备";
    const endpointHost = String(raw.endpointHost || raw.host || "").trim() || extractHost(endpoint);
    const lastSentAt = raw.lastSentAt ?? raw.lastSuccessAt ?? raw.lastPushedAt ?? null;
    const createdAt = raw.createdAt ?? null;
    const lastError = typeof raw.lastError === "string" ? raw.lastError.trim() : "";
    const failureCount = Number.isFinite(Number(raw.failureCount)) ? Number(raw.failureCount) : 0;
    const isCurrent = Boolean(raw.isCurrent);
    return {
      id,
      endpoint,
      deviceName,
      endpointHost,
      lastSentAt,
      createdAt,
      lastError,
      failureCount,
      isCurrent,
    };
  }

  function isCurrentSubscription(item) {
    if (!item) return false;
    if (item.isCurrent) return true;
    if (state.currentEndpoint && item.endpoint && item.endpoint === state.currentEndpoint) return true;
    if (state.currentSubId && item.id && item.id === state.currentSubId) return true;
    return false;
  }

  function formatTimestamp(val) {
    if (val === null || val === undefined || val === "") return "尚未发送";
    let ms = NaN;
    if (typeof val === "number") {
      ms = val;
    } else if (/^\d+$/.test(String(val).trim())) {
      ms = Number(String(val).trim());
    } else {
      ms = Date.parse(String(val));
    }
    if (!Number.isFinite(ms) || ms <= 0) return "尚未发送";
    const diffMs = Date.now() - ms;
    if (diffMs >= 0 && diffMs < 60 * 1000) return "刚刚";
    if (diffMs >= 0 && diffMs < 60 * 60 * 1000) return `${Math.floor(diffMs / 60000)} 分钟前`;
    if (diffMs >= 0 && diffMs < 24 * 60 * 60 * 1000) return `${Math.floor(diffMs / 3600000)} 小时前`;
    if (diffMs >= 0 && diffMs < 7 * 24 * 60 * 60 * 1000) return `${Math.floor(diffMs / 86400000)} 天前`;
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    const nowYear = new Date().getFullYear();
    const mdhm = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return d.getFullYear() === nowYear ? mdhm : `${d.getFullYear()}-${mdhm}`;
  }

  function urlBase64ToUint8Array(base64String) {
    const clean = String(base64String || "").trim().replace(/\s+/g, "");
    const padding = "=".repeat((4 - (clean.length % 4)) % 4);
    const base64 = (clean + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    const output = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i++) {
      output[i] = rawData.charCodeAt(i);
    }
    return output;
  }

  function uint8ArraysEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function emitToast(message, isError = false) {
    const text = String(message || "").trim();
    if (!text) return;
    if (typeof deps.showToast === "function") {
      try {
        deps.showToast(text, Boolean(isError));
      } catch {}
    }
  }

  function showNotice(msg) {
    state.notice = String(msg || "");
    if (noticeTimer) clearTimeout(noticeTimer);
    if (state.notice) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        state.notice = "";
        render();
      }, NOTICE_TTL_MS);
      noticeTimer?.unref?.();
    }
  }

  async function defaultApi(url, opts = {}) {
    const headers = {
      "X-Requested-With": "fetch",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers || {}),
    };
    const resp = await fetch(url, {
      ...opts,
      headers,
      credentials: "same-origin",
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) {
      const err = new Error(String(data?.error || `HTTP ${resp.status}`));
      err.status = resp.status;
      err.code = data?.code || "";
      err.data = data;
      throw err;
    }
    return data;
  }

  async function requestJson(url, opts = {}) {
    const fn = typeof deps.api === "function" ? deps.api : defaultApi;
    return fn(url, opts);
  }

  function getMountEl() {
    if (deps.mountEl) return deps.mountEl;
    if (typeof document !== "undefined") {
      return document.getElementById("pwaPushSettingsMount");
    }
    return null;
  }

  function handleSwMessage(ev) {
    const data = ev && ev.data;
    if (!data || typeof data !== "object") return;
    if (data.type !== "workbench_push_navigate") return;
    const chatId = String(data.chatId || "").trim();
    const itemId = String(data.itemId || "").trim();
    if (chatId && typeof deps.onNavigateChat === "function") {
      deps.onNavigateChat(chatId, { itemId, source: "push" });
      return;
    }
    if (typeof deps.onOpenInbox === "function") {
      deps.onOpenInbox({ itemId, chatId, source: "push" });
    }
  }

  function bindSwMessageListener() {
    if (swListenerBound) return;
    const env = detectEnvironment();
    if (!env.hasServiceWorker || typeof navigator.serviceWorker.addEventListener !== "function") {
      return;
    }
    swListenerBound = true;
    navigator.serviceWorker.addEventListener("message", handleSwMessage);
  }

  async function registerServiceWorker() {
    bindSwMessageListener();
    const env = detectEnvironment();
    if (!env.hasServiceWorker || !env.isSecureContext) {
      return null;
    }
    if (swRegisterPromise) return swRegisterPromise;
    swRegisterPromise = (async () => {
      try {
        const reg = await navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE });
        state.swRegistered = true;
        state.swError = "";
        return reg;
      } catch (err) {
        state.swRegistered = false;
        state.swError = String(err?.message || "Service Worker 注册失败");
        swRegisterPromise = null;
        return null;
      }
    })();
    return swRegisterPromise;
  }

  async function getExistingRegistration() {
    const env = detectEnvironment();
    if (!env.hasServiceWorker || typeof navigator.serviceWorker.getRegistration !== "function") {
      return null;
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration(SW_SCOPE);
      if (reg) state.swRegistered = true;
      return reg || null;
    } catch {
      return null;
    }
  }

  async function syncCurrentSubscriptionEndpoint() {
    const reg = await getExistingRegistration();
    if (!reg || !reg.pushManager || typeof reg.pushManager.getSubscription !== "function") {
      state.currentEndpoint = "";
      return null;
    }
    try {
      const sub = await reg.pushManager.getSubscription();
      state.currentEndpoint = sub && sub.endpoint ? String(sub.endpoint) : "";
      return sub || null;
    } catch {
      state.currentEndpoint = "";
      return null;
    }
  }

  function consumeInitialDeepLink() {
    if (typeof window === "undefined" || !window.location) return "";
    let params;
    try {
      params = new URLSearchParams(window.location.search || "");
    } catch {
      return "";
    }
    const chatId = String(params.get("chatId") || "").trim();
    const itemId = String(params.get("itemId") || "").trim();
    if (!chatId) return "";

    params.delete("chatId");
    if (itemId) params.delete("itemId");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname || "/"}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash || ""}`;
    try {
      if (window.history && typeof window.history.replaceState === "function") {
        window.history.replaceState(window.history.state, "", nextUrl);
      }
    } catch {}

    if (typeof deps.onNavigateChat === "function") {
      deps.onNavigateChat(chatId, { itemId, source: "deep_link" });
    }
    return chatId;
  }

  function isCurrentDeviceSubscribed() {
    return state.subscriptions.some((item) => isCurrentSubscription(item));
  }

  function formatStatusSummary(env, currentSubscribed) {
    if (env.needsHttps) return { text: "需要 HTTPS", dotClass: "is-warn" };
    if (env.isIosBrowser) return { text: "需添加到主屏幕", dotClass: "is-warn" };
    if (env.permission === "denied") return { text: "权限已拦截", dotClass: "is-error" };
    if (!env.supported) return { text: "不支持推送", dotClass: "" };
    if (!state.loadedOnce) return { text: state.loading ? "读取中" : "待刷新", dotClass: "" };
    if (state.error && !state.config.publicKey) return { text: "读取失败", dotClass: "is-error" };
    if (!state.config.publicKey) return { text: "服务端未启用", dotClass: "" };
    if (currentSubscribed) return { text: "本机已开启", dotClass: "is-ok" };
    return { text: "本机未开启", dotClass: "" };
  }

  function formatEnvProtocolText(env) {
    if (env.isHttps) return "HTTPS";
    if (env.isLoopback) return "本机回环";
    return "非 HTTPS";
  }

  function formatPermissionText(permission) {
    if (permission === "granted") return "已允许";
    if (permission === "denied") return "已拦截";
    if (permission === "default") return "未请求";
    return "不支持";
  }

  function renderGuidance(env) {
    if (env.needsHttps) {
      return `
        <div class="pp-guide">
          <div class="pp-guide-title">当前为非受信任 HTTP 地址，浏览器无法启用 Web Push</div>
          <div class="pp-guide-text">请通过受信任 HTTPS 访问（例如免费 mkcert、Cloudflare Tunnel 或 Tailscale）后再开启本机推送。</div>
        </div>
      `;
    }
    if (env.isIosBrowser) {
      return `
        <div class="pp-guide">
          <div class="pp-guide-title">iPhone / iPad 需从主屏幕图标打开才能接收推送</div>
          <ol class="pp-guide-steps">
            <li>点底部分享按钮，选择「添加到主屏幕」</li>
            <li>回到桌面从「Workbench」图标打开，再回来开启本机推送</li>
          </ol>
        </div>
      `;
    }
    if (env.permission === "denied") {
      return `
        <div class="pp-guide">
          <div class="pp-guide-title">系统通知权限已被拦截</div>
          <div class="pp-guide-text">请在浏览器或系统通知设置中重新允许此站点发送通知，然后重试开启。</div>
        </div>
      `;
    }
    if (!env.supported) {
      return `
        <div class="pp-guide">
          <div class="pp-guide-title">当前浏览器不支持 Web Push 通知</div>
          <div class="pp-guide-text">请使用新版 Safari（iOS 16.4+ 主屏应用）、Chrome 或 Edge 访问。</div>
        </div>
      `;
    }
    if (state.loadedOnce && !state.error && !state.config.publicKey) {
      return `
        <div class="pp-guide">
          <div class="pp-guide-title">服务端尚未启用 Web Push</div>
          <div class="pp-guide-text">未读取到 VAPID 公钥，请确认服务端已完成推送服务配置后点击刷新。</div>
        </div>
      `;
    }
    return "";
  }

  function render() {
    const mount = getMountEl();
    if (!mount) return;

    const env = detectEnvironment();
    const currentSubscribed = isCurrentDeviceSubscribed();
    const localPendingSync = Boolean(state.currentEndpoint && !currentSubscribed && state.loadedOnce);
    const status = formatStatusSummary(env, currentSubscribed);
    const busy = state.subscribing || state.unsubscribing || state.testing;
    const canEnable = Boolean(env.canSubscribe && state.config.publicKey && !busy);
    const canTest = Boolean(state.config.publicKey && state.subscriptions.length > 0 && !busy);
    const displayError = state.error || state.swError;
    const guidanceHtml = renderGuidance(env);
    const modeLabel = env.isStandalone ? "主屏 PWA" : "浏览器";

    const listHtml =
      state.subscriptions.length === 0
        ? `<div class="pp-empty-row">${state.loading && !state.loadedOnce ? "正在读取订阅设备..." : "暂无已订阅设备"}</div>`
        : state.subscriptions
            .map((item, idx) => {
              const isCurrent = isCurrentSubscription(item);
              const isRemoving = state.removingKey === String(item.id || item.endpoint || idx);
              const sentLabel = formatTimestamp(item.lastSentAt);
              return `
                <div class="pp-device-row" role="listitem">
                  <div class="pp-device-main">
                    <div class="pp-device-title">
                      <span class="pp-device-name">${esc(item.deviceName)}</span>
                      ${isCurrent ? `<span class="pp-device-tag">本机</span>` : ""}
                    </div>
                    <div class="pp-device-meta">
                      ${item.endpointHost ? `<span class="pp-device-host">${esc(item.endpointHost)}</span>` : ""}
                      <span class="pp-device-time">最近发送 ${esc(sentLabel)}</span>
                    </div>
                    ${item.lastError ? `<div class="pp-device-err">${esc(item.lastError)}</div>` : ""}
                  </div>
                  <div class="pp-device-actions">
                    <button type="button" class="btn btn-ghost btn-xs pp-remove-btn" data-pp-remove-idx="${idx}"${isRemoving || busy ? " disabled" : ""}>${isRemoving ? "移除中..." : "移除"}</button>
                  </div>
                </div>
              `;
            })
            .join("");

    mount.innerHTML = `
      <div class="pp-section" data-pp-section>
        <div class="pp-head">
          <div class="pp-head-left">
            <h3>移动端通知与 PWA</h3>
            <span class="pp-status-inline">
              <span class="pp-status-dot ${esc(status.dotClass)}" aria-hidden="true"></span>
              <span>${esc(status.text)}</span>
            </span>
          </div>
          <button type="button" class="btn btn-ghost btn-xs" data-pp-refresh${state.loading ? " disabled" : ""}>${state.loading ? "刷新中..." : "刷新"}</button>
        </div>

        <div class="pp-error-bar${displayError ? "" : " hidden"}" role="alert">${esc(displayError)}</div>
        <div class="pp-notice-bar${state.notice ? "" : " hidden"}" role="status">${esc(state.notice)}</div>

        <div class="pp-env-row">
          <div class="pp-env-meta">
            <span class="pp-env-item">
              <span class="pp-env-label">连接</span>
              <span class="pp-env-value">${esc(formatEnvProtocolText(env))}</span>
            </span>
            <span class="pp-env-item">
              <span class="pp-env-label">形态</span>
              <span class="pp-env-value">${esc(modeLabel)}</span>
            </span>
            <span class="pp-env-item">
              <span class="pp-env-label">权限</span>
              <span class="pp-env-value">${esc(formatPermissionText(env.permission))}</span>
            </span>
          </div>
          <div class="pp-env-actions">
            ${
              currentSubscribed
                ? `<button type="button" class="btn btn-secondary btn-sm" data-pp-unsubscribe${busy ? " disabled" : ""}>${state.unsubscribing ? "关闭中..." : "关闭本机推送"}</button>`
                : `<button type="button" class="btn btn-primary btn-sm" data-pp-subscribe${canEnable ? "" : " disabled"}>${state.subscribing ? "开启中..." : "开启本机推送"}</button>`
            }
            <button type="button" class="btn btn-secondary btn-sm" data-pp-test${canTest ? "" : " disabled"}>${state.testing ? "发送中..." : "发送测试推送"}</button>
          </div>
        </div>

        ${localPendingSync ? `<div class="pp-notice-bar" role="status">本机浏览器已有推送订阅但尚未登记到服务端，点击「开启本机推送」即可同步。</div>` : ""}
        ${guidanceHtml}

        <div>
          <div class="pp-subhead">
            <span class="pp-subhead-title">已订阅设备</span>
            <span class="pp-subhead-count">${state.subscriptions.length}</span>
          </div>
          <div class="pp-flat-list" role="list">
            ${listHtml}
          </div>
        </div>
      </div>
    `;
  }

  function applyConfigResponse(data) {
    const src = data && typeof data === "object" ? data : {};
    const publicKey = String(src.publicKey || src.vapidPublicKey || "").trim();
    const enabled = typeof src.enabled === "boolean" ? src.enabled : Boolean(publicKey);
    const rawList = Array.isArray(src.subscriptions) ? src.subscriptions : [];
    state.config = { enabled, publicKey };
    state.subscriptions = rawList.map(normalizeSubscription).filter(Boolean);
    if (state.currentSubId && !state.subscriptions.some((item) => item.id === state.currentSubId)) {
      writeStoredSubId("");
    }
    state.loadedOnce = true;
  }

  async function refresh() {
    if (state.loading) return state.config;
    state.loading = true;
    render();
    try {
      const [cfg] = await Promise.all([
        requestJson("/api/push/config"),
        syncCurrentSubscriptionEndpoint(),
      ]);
      state.error = "";
      applyConfigResponse(cfg);
      return cfg;
    } catch (err) {
      state.error = String(err?.message || "读取推送配置失败");
      state.loadedOnce = true;
      return null;
    } finally {
      state.loading = false;
      render();
    }
  }

  async function subscribeCurrentDevice() {
    if (state.subscribing) return;
    const env = detectEnvironment();
    if (env.needsHttps) {
      state.error = "当前为非 HTTPS 地址，无法开启 Web Push。请改用受信任 HTTPS 访问。";
      render();
      return;
    }
    if (env.isIosBrowser) {
      state.error = "请先添加到主屏幕，并从主屏幕图标打开后再开启本机推送。";
      render();
      return;
    }
    if (!env.supported) {
      state.error = "当前浏览器不支持 Web Push 通知。";
      render();
      return;
    }
    const publicKey = String(state.config.publicKey || "").trim();
    if (!publicKey) {
      state.error = "服务端尚未启用 Web Push（缺少 VAPID 公钥）。";
      render();
      return;
    }

    state.subscribing = true;
    state.error = "";
    render();

    try {
      // Request permission first to preserve transient user gesture activation on iOS Safari.
      if (env.permission === "default" && typeof window.Notification.requestPermission === "function") {
        const perm = await window.Notification.requestPermission();
        if (perm !== "granted") {
          state.error = perm === "denied" ? "通知权限已被拦截，请在浏览器设置中允许。" : "未授予通知权限。";
          emitToast(state.error, perm === "denied");
          return;
        }
      } else if (env.permission === "denied") {
        state.error = "通知权限已被拦截，请在浏览器设置中允许。";
        return;
      }

      const reg = await registerServiceWorker();
      if (!reg) {
        throw new Error(state.swError || "Service Worker 注册失败，请确认使用受信任的 HTTPS 连接");
      }
      if (!reg.pushManager) {
        throw new Error(state.swError || "Service Worker 尚未就绪");
      }

      const appServerKey = urlBase64ToUint8Array(publicKey);
      let sub = await reg.pushManager.getSubscription();
      if (sub && sub.options && sub.options.applicationServerKey) {
        const existingKey = new Uint8Array(sub.options.applicationServerKey);
        if (!uint8ArraysEqual(existingKey, appServerKey)) {
          try {
            await sub.unsubscribe();
          } catch {}
          sub = null;
        }
      }
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey,
        });
      }

      const subJson = typeof sub.toJSON === "function" ? sub.toJSON() : { endpoint: sub.endpoint };
      const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "";
      const deviceLabel = inferDeviceName();
      const res = await requestJson("/api/push/subscribe", {
        method: "POST",
        body: JSON.stringify({
          subscription: subJson,
          deviceLabel,
          deviceName: deviceLabel,
          userAgent: ua,
        }),
      });
      state.currentEndpoint = String(subJson.endpoint || sub.endpoint || "");
      const savedId = String(res?.subscription?.id || res?.id || "").trim();
      if (savedId) writeStoredSubId(savedId);
      if (Array.isArray(res?.subscriptions)) {
        state.subscriptions = res.subscriptions.map(normalizeSubscription).filter(Boolean);
      }
      showNotice("已开启本机推送通知");
      emitToast("已开启本机推送通知");
      await refresh();
    } catch (err) {
      state.error = String(err?.message || "开启本机推送失败");
      emitToast(state.error, true);
    } finally {
      state.subscribing = false;
      render();
    }
  }

  async function unsubscribeTarget(item, { isCurrent = false, rowKey = "" } = {}) {
    const endpoint = String(item?.endpoint || (isCurrent ? state.currentEndpoint : "") || "").trim();
    const id = String(item?.id || (isCurrent ? state.currentSubId : "") || "").trim();
    if (!endpoint && !id) return;

    if (rowKey) state.removingKey = rowKey;
    else state.unsubscribing = true;
    state.error = "";
    render();

    try {
      const payload = {};
      if (id) payload.id = id;
      if (endpoint) payload.endpoint = endpoint;
      const res = await requestJson("/api/push/unsubscribe", {
        method: "POST",
        body: JSON.stringify(payload),
      });

      if (isCurrent) {
        const browserSub = await syncCurrentSubscriptionEndpoint();
        if (browserSub && (!endpoint || browserSub.endpoint === endpoint)) {
          try {
            await browserSub.unsubscribe();
          } catch {}
        }
        state.currentEndpoint = "";
        writeStoredSubId("");
      }

      if (Array.isArray(res?.subscriptions)) {
        state.subscriptions = res.subscriptions.map(normalizeSubscription).filter(Boolean);
      } else {
        state.subscriptions = state.subscriptions.filter((entry) => {
          if (id && entry.id) return entry.id !== id;
          if (endpoint && entry.endpoint) return entry.endpoint !== endpoint;
          return true;
        });
      }

      const msg = isCurrent ? "已关闭本机推送" : "已移除订阅设备";
      showNotice(msg);
      emitToast(msg);
      await refresh();
    } catch (err) {
      state.error = String(err?.message || (isCurrent ? "关闭本机推送失败" : "移除订阅设备失败"));
      emitToast(state.error, true);
    } finally {
      state.removingKey = "";
      state.unsubscribing = false;
      render();
    }
  }

  async function unsubscribeCurrentDevice() {
    if (state.unsubscribing) return;
    const currentItem = state.subscriptions.find((item) => isCurrentSubscription(item)) || {
      id: state.currentSubId || "",
      endpoint: state.currentEndpoint,
    };
    await unsubscribeTarget(currentItem, { isCurrent: true });
  }

  async function sendTestPush() {
    if (state.testing) return;
    state.testing = true;
    state.error = "";
    render();
    try {
      const payload =
        isCurrentDeviceSubscribed() && state.currentEndpoint ? { endpoint: state.currentEndpoint } : {};
      const res = await requestJson("/api/push/test", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const hasTotal =
        res && res.total !== undefined && res.total !== null && Number.isFinite(Number(res.total));
      const total = hasTotal ? Number(res.total) : NaN;
      const removed = res && Number.isFinite(Number(res.removed)) ? Number(res.removed) : 0;
      const hasCounts = res && Number.isFinite(Number(res.sent)) && Number.isFinite(Number(res.failed));
      if (hasCounts) {
        const sent = Number(res.sent);
        const failed = Number(res.failed);
        if (sent === 0 && failed === 0 && removed > 0) {
          const msg = `已自动清理 ${removed} 个失效订阅，请重新开启本机推送`;
          state.error = msg;
          emitToast(msg, true);
        } else if (hasTotal && total === 0) {
          const msg = "未匹配到已订阅设备，请先开启本机推送";
          state.error = msg;
          emitToast(msg, true);
        } else if (sent > 0 && failed === 0) {
          const msg = `已发送测试推送（${sent} 台设备）`;
          showNotice(msg);
          emitToast(msg);
        } else if (sent > 0 && failed > 0) {
          const msg = `测试推送部分成功（成功 ${sent}，失败 ${failed}）`;
          showNotice(msg);
          emitToast(msg);
        } else if (failed > 0) {
          const msg = `测试推送失败（${failed} 台设备）`;
          state.error = msg;
          emitToast(msg, true);
        } else {
          const msg = String(res.message || "测试推送已提交");
          showNotice(msg);
          emitToast(msg);
        }
      } else if (hasTotal && total === 0) {
        const msg = "未匹配到已订阅设备，请先开启本机推送";
        state.error = msg;
        emitToast(msg, true);
      } else {
        const msg = String(res?.message || "已发送测试推送");
        showNotice(msg);
        emitToast(msg);
      }
      const preservedError = state.error;
      await refresh();
      if (preservedError && !state.error) {
        state.error = preservedError;
      }
    } catch (err) {
      state.error = String(err?.message || "发送测试推送失败");
      emitToast(state.error, true);
    } finally {
      state.testing = false;
      render();
    }
  }

  function bindDomListeners() {
    if (domListenersBound || typeof document === "undefined") return;
    domListenersBound = true;
    document.addEventListener("click", (ev) => {
      const target = ev?.target;
      if (!target || typeof target.closest !== "function") return;
      if (!target.closest("[data-pp-section]")) return;
      if (target.closest("[data-pp-refresh]")) {
        void refresh();
        return;
      }
      if (target.closest("[data-pp-subscribe]")) {
        void subscribeCurrentDevice();
        return;
      }
      if (target.closest("[data-pp-unsubscribe]")) {
        void unsubscribeCurrentDevice();
        return;
      }
      if (target.closest("[data-pp-test]")) {
        void sendTestPush();
        return;
      }
      const removeBtn = target.closest("[data-pp-remove-idx]");
      if (removeBtn) {
        const idx = Number(removeBtn.getAttribute("data-pp-remove-idx"));
        if (!Number.isInteger(idx) || idx < 0 || idx >= state.subscriptions.length) return;
        const item = state.subscriptions[idx];
        const rowKey = String(item.id || item.endpoint || idx);
        void unsubscribeTarget(item, { isCurrent: isCurrentSubscription(item), rowKey });
      }
    });
  }

  function init(options = {}) {
    if (options && typeof options === "object") {
      if ("mountEl" in options) deps.mountEl = options.mountEl || null;
      if (typeof options.api === "function") deps.api = options.api;
      if (typeof options.showToast === "function") deps.showToast = options.showToast;
      if (typeof options.onNavigateChat === "function") deps.onNavigateChat = options.onNavigateChat;
      if (typeof options.onOpenInbox === "function") deps.onOpenInbox = options.onOpenInbox;
    }
    state.initialized = true;
    bindSwMessageListener();
    bindDomListeners();
    render();
  }

  function onOpenTab() {
    if (!state.initialized) init();
    render();
    void refresh();
  }

  return {
    init,
    onOpenTab,
    refresh,
    registerServiceWorker,
    consumeInitialDeepLink,
    detectEnvironment,
  };
});
