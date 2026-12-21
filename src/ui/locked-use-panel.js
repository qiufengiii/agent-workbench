/* ==========================================================================
   Agent Workbench — Locked Use Settings Panel & Global Active Strip
   Zero-dependency Vanilla JS (UMD + window.WorkbenchLockedUse)
   Security: strictly opt-in, never runs sudo or mutates system plugins.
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
    window.WorkbenchLockedUse = api;
  }
  if (root && typeof root === "object" && root !== (typeof window !== "undefined" ? window : null)) {
    root.WorkbenchLockedUse = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DEFAULT_CONFIG = Object.freeze({
    enabled: false,
    autoUnlockForAutomations: true,
    autoUnlockForRemoteBrowser: true,
    autoUnlockForRemoteChat: false,
    curtainStyle: "black",
    maxSessionMinutes: 30,
    idleRelockMinutes: 5,
    ticketTtlSeconds: 10,
    relockOnTaskFinish: true,
    virtualDisplayFallback: false,
  });

  const DEFAULT_COMMANDS = Object.freeze([
    {
      id: "preflight",
      label: "只读环境预检",
      command: "bash macos/locked-use-plugin/preflight.sh --json",
    },
    {
      id: "build",
      label: "构建 Universal 插件",
      command: "bash macos/locked-use-plugin/build-plugin.sh",
    },
    {
      id: "install",
      label: "安装插件并登记授权规则（需人工终端执行）",
      command: "sudo bash macos/locked-use-plugin/install.sh --confirm-system-install",
    },
    {
      id: "rollback",
      label: "一键回滚并恢复系统默认登录（需人工终端执行）",
      command: "sudo bash macos/locked-use-plugin/uninstall.sh",
    },
  ]);

  const DEFAULT_CHECKS = Object.freeze([
    {
      id: "plugin_installed",
      label: "AuthorizationPlugin 安装",
      ok: false,
      status: "unknown",
      detail: "点击“重新预检”查看本机插件状态",
    },
    {
      id: "universal_arch",
      label: "Universal 架构 (arm64 / x86_64)",
      ok: false,
      status: "unknown",
      detail: "待预检确认",
    },
    {
      id: "code_signature",
      label: "代码签名",
      ok: false,
      status: "unknown",
      detail: "待预检确认",
    },
    {
      id: "authorization_db",
      label: "authorizationdb 原生回退",
      ok: false,
      status: "unknown",
      detail: "待预检确认",
    },
    {
      id: "curtain_keychain_boundary",
      label: "防窥遮罩与 login.keychain-db 边界",
      ok: false,
      status: "unknown",
      detail: "受控解锁后 login.keychain-db 保持锁定态",
    },
  ]);

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatStatusLabel(status) {
    if (!status) return { text: "未启用", dotClass: "" };
    if (status.lockedUseActive) return { text: "受控解锁运行中", dotClass: "is-active" };
    if (!status.enabled) return { text: "未启用", dotClass: "" };
    if (status.lastError) return { text: "存在异常", dotClass: "is-error" };
    if (!status.nativeConnected) return { text: "原生离线", dotClass: "" };
    if (status.screenLocked) {
      return status.ready
        ? { text: "锁屏待命", dotClass: "is-ready" }
        : { text: "锁屏（未就绪）", dotClass: "is-error" };
    }
    if (status.ready) return { text: "已就绪", dotClass: "is-ready" };
    return { text: "待预检", dotClass: "" };
  }

  function formatCheckStateText(check) {
    if (!check) return "待检";
    if (check.ok) return "通过";
    const st = String(check.status || "").toLowerCase();
    if (st === "unsupported") return "不支持";
    if (st === "unknown" || st === "") return "待检";
    return "未通过";
  }

  function formatKeychainText(val) {
    if (val === true) return "保持锁定";
    if (val === false) return "已解锁";
    return "待检测";
  }

  function normalizeConfig(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    return {
      enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_CONFIG.enabled,
      autoUnlockForAutomations:
        typeof src.autoUnlockForAutomations === "boolean"
          ? src.autoUnlockForAutomations
          : DEFAULT_CONFIG.autoUnlockForAutomations,
      autoUnlockForRemoteBrowser:
        typeof src.autoUnlockForRemoteBrowser === "boolean"
          ? src.autoUnlockForRemoteBrowser
          : DEFAULT_CONFIG.autoUnlockForRemoteBrowser,
      autoUnlockForRemoteChat:
        typeof src.autoUnlockForRemoteChat === "boolean"
          ? src.autoUnlockForRemoteChat
          : DEFAULT_CONFIG.autoUnlockForRemoteChat,
      curtainStyle: src.curtainStyle === "wallpaper" ? "wallpaper" : "black",
      maxSessionMinutes: Number.isFinite(Number(src.maxSessionMinutes))
        ? Math.min(240, Math.max(1, Math.round(Number(src.maxSessionMinutes))))
        : DEFAULT_CONFIG.maxSessionMinutes,
      idleRelockMinutes: Number.isFinite(Number(src.idleRelockMinutes))
        ? Math.min(120, Math.max(1, Math.round(Number(src.idleRelockMinutes))))
        : DEFAULT_CONFIG.idleRelockMinutes,
      ticketTtlSeconds: Number.isFinite(Number(src.ticketTtlSeconds))
        ? Math.min(15, Math.max(3, Math.round(Number(src.ticketTtlSeconds))))
        : DEFAULT_CONFIG.ticketTtlSeconds,
      relockOnTaskFinish:
        typeof src.relockOnTaskFinish === "boolean"
          ? src.relockOnTaskFinish
          : DEFAULT_CONFIG.relockOnTaskFinish,
      virtualDisplayFallback:
        typeof src.virtualDisplayFallback === "boolean"
          ? src.virtualDisplayFallback
          : DEFAULT_CONFIG.virtualDisplayFallback,
    };
  }

  const state = {
    initialized: false,
    status: null,
    draft: { ...DEFAULT_CONFIG },
    dirty: false,
    loading: false,
    saving: false,
    preflighting: false,
    relocking: false,
    commandsOpen: false,
    error: "",
    notice: "",
    copiedId: "",
  };

  let copiedTimer = null;
  let noticeTimer = null;
  const observedBannerEls = typeof WeakSet === "function" ? new WeakSet() : null;
  let bannerResizeObserver = null;
  let bannerListenersBound = false;
  const listeners = new Set();

  function notifyListeners() {
    const snap = getStatus();
    for (const cb of listeners) {
      try {
        cb(snap);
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
        renderSettingsPanel();
      }, 3600);
      noticeTimer?.unref?.();
    }
  }

  async function requestJson(url, opts = {}) {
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

  async function copyText(text, cmdId) {
    const clean = String(text || "");
    if (!clean) return;
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(clean);
        ok = true;
      }
    } catch {}
    if (!ok && typeof document !== "undefined") {
      try {
        const ta = document.createElement("textarea");
        ta.value = clean;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch {}
    }
    if (ok) {
      state.copiedId = cmdId;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copiedTimer = null;
        state.copiedId = "";
        renderSettingsPanel();
      }, 1800);
      copiedTimer?.unref?.();
      renderSettingsPanel();
    }
  }

  function isBannerVisible(el) {
    if (!el) return false;
    if (typeof el.classList?.contains === "function") {
      return !el.classList.contains("hidden");
    }
    if (el.classList?.classes instanceof Set) {
      return !el.classList.classes.has("hidden");
    }
    if (el.classes instanceof Set) {
      return !el.classes.has("hidden");
    }
    return true;
  }

  function measureBannerHeight(el) {
    if (!isBannerVisible(el)) return 0;
    let h = 0;
    try {
      if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if (rect && Number.isFinite(rect.height) && rect.height > 0) {
          h = rect.height;
        }
      }
    } catch {}
    if (h <= 0) {
      const offsetH = Number(el.offsetHeight || 0);
      if (Number.isFinite(offsetH) && offsetH > 0) h = offsetH;
    }
    return h > 0 ? Math.ceil(h) : 0;
  }

  function observeBannerElement(el) {
    if (!el || typeof ResizeObserver !== "function") return;
    if (!bannerResizeObserver) {
      bannerResizeObserver = new ResizeObserver(() => {
        syncTopBannerOffsets();
      });
    }
    if (observedBannerEls) {
      if (observedBannerEls.has(el)) return;
      observedBannerEls.add(el);
    }
    try {
      bannerResizeObserver.observe(el);
    } catch {}
  }

  function setRootCssPx(style, name, pxValue) {
    if (!style || typeof style.setProperty !== "function") return false;
    const next = `${Math.max(0, Math.ceil(Number(pxValue) || 0))}px`;
    const prev = typeof style.getPropertyValue === "function" ? style.getPropertyValue(name) : "";
    if (prev === next) return false;
    style.setProperty(name, next);
    return (prev || "0px") !== next;
  }

  function syncTopBannerOffsets() {
    if (typeof document === "undefined") {
      return { sseVisible: false, luVisible: false, sseHeight: 0, luHeight: 0, totalHeight: 0 };
    }
    const rootEl = document.documentElement;
    const sseEl = document.getElementById("sseReconnectBanner");
    const luEl = document.getElementById("lockedUseActiveBanner");

    if (sseEl) observeBannerElement(sseEl);
    if (luEl) observeBannerElement(luEl);

    const sseVisible = isBannerVisible(sseEl);
    const luVisible = isBannerVisible(luEl);
    const hasAny = sseVisible || luVisible;

    // Toggle root state classes before measuring so stacked/titlebar padding rules apply first.
    rootEl?.classList?.toggle?.("has-sse-banner", sseVisible);
    rootEl?.classList?.toggle?.("has-lu-banner", luVisible);
    rootEl?.classList?.toggle?.("has-top-banner", hasAny);

    const sseHeight = sseVisible ? measureBannerHeight(sseEl) : 0;
    const luHeight = luVisible ? measureBannerHeight(luEl) : 0;
    const totalHeight = sseHeight + luHeight;

    let changed = false;
    if (rootEl?.style) {
      changed = setRootCssPx(rootEl.style, "--sse-banner-height", sseHeight) || changed;
      changed = setRootCssPx(rootEl.style, "--lu-banner-height", luHeight) || changed;
      changed = setRootCssPx(rootEl.style, "--top-banner-height", totalHeight) || changed;
    }

    if (changed && typeof window !== "undefined") {
      const syncBounds = () => {
        try {
          window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true });
        } catch {}
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(syncBounds);
      } else {
        syncBounds();
      }
    }

    return { sseVisible, luVisible, sseHeight, luHeight, totalHeight };
  }

  function bindBannerResizeListeners() {
    if (bannerListenersBound || typeof window === "undefined") return;
    bannerListenersBound = true;
    const onResize = () => syncTopBannerOffsets();
    window.addEventListener?.("resize", onResize);
    window.visualViewport?.addEventListener?.("resize", onResize);
    window.addEventListener?.("workbench-native-fullscreen", onResize);
    if (typeof document !== "undefined") {
      document.addEventListener?.("workbench-native-fullscreen", onResize);
    }
  }

  function renderGlobalBanner() {
    if (typeof document === "undefined") return;
    const banner = document.getElementById("lockedUseActiveBanner");
    if (!banner) {
      syncTopBannerOffsets();
      return;
    }
    const st = state.status;
    const active = Boolean(st && st.lockedUseActive === true);
    banner.classList.toggle("hidden", !active);
    if (!active) {
      syncTopBannerOffsets();
      return;
    }

    const leaseCount = Number(st?.activeLeaseCount || 0);
    const metaParts = [];
    if (leaseCount > 0) metaParts.push(`活跃租约 ${leaseCount}`);
    if (st?.keychainLocked === true) metaParts.push("login.keychain-db 已锁定");

    banner.innerHTML =
      `<span class="lu-banner-dot" aria-hidden="true"></span>` +
      `<span class="lu-banner-title">受控解锁运行中</span>` +
      (metaParts.length > 0
        ? `<span class="lu-banner-meta">${esc(metaParts.join(" · "))}</span>`
        : "") +
      `<button type="button" class="lu-banner-btn" data-lu-banner-relock${state.relocking ? " disabled" : ""}>${state.relocking ? "回锁中..." : "立即回锁"}</button>`;
    syncTopBannerOffsets();
  }

  function getChecksToRender(status) {
    const rawChecks = status?.preflight?.checks;
    if (Array.isArray(rawChecks) && rawChecks.length > 0) {
      return rawChecks;
    }
    return DEFAULT_CHECKS.map((item) => {
      if (item.id === "plugin_installed" && status?.pluginInstalled === true) {
        return { ...item, ok: true, status: "ok", detail: status.pluginVersion ? `已安装 (${status.pluginVersion})` : "已安装" };
      }
      if (item.id === "plugin_installed" && status?.pluginInstalled === false) {
        return { ...item, ok: false, status: "fail", detail: "未检测到插件，请展开下方命令人工安装" };
      }
      return item;
    });
  }

  function renderSettingsPanel() {
    if (typeof document === "undefined") return;
    const mount = document.getElementById("lockedUseSettingsMount");
    if (!mount) return;

    const st = state.status;
    const d = state.draft;
    const label = formatStatusLabel(st);
    const checks = getChecksToRender(st);
    const commands = Array.isArray(st?.commands) && st.commands.length > 0 ? st.commands : DEFAULT_COMMANDS;
    const leaseCount = Number(st?.activeLeaseCount || 0);
    const canRelock = Boolean(st?.nativeConnected && (st?.lockedUseActive || leaseCount > 0));
    const displayError = state.error || (typeof st?.lastError === "string" ? st.lastError.trim() : "");
    const preflightMeta = st?.preflight?.summary
      ? `${st.preflight.summary}`
      : st?.preflight?.checkedAt
        ? "已完成预检"
        : "尚未执行预检";

    mount.innerHTML = `
      <div class="lu-section" data-lu-section>
        <div class="lu-head">
          <div class="lu-head-left">
            <h3>锁屏受控运行（Locked Use）</h3>
            <span class="lu-status-inline">
              <span class="lu-status-dot ${esc(label.dotClass)}" aria-hidden="true"></span>
              <span>${esc(label.text)}</span>
            </span>
          </div>
          <label class="toggle-row" style="margin:0;padding:4px 8px;">
            <input type="checkbox" data-lu-field="enabled"${d.enabled ? " checked" : ""} />
            <div class="toggle-title">启用 Locked Use</div>
          </label>
        </div>

        <div class="lu-boundary-note">
          默认关闭（显式 Opt-in）。开启后，仅在按需触发时使用单次票据进行受控解锁并叠加防窥遮罩；期间 <code>login.keychain-db</code> 保持锁定态，依赖登录钥匙串的凭据操作不会被自动放行。工作台 UI 绝不自动执行 <code>sudo</code> 或修改系统授权数据库。
        </div>

        <div class="lu-error-bar${displayError ? "" : " hidden"}" role="alert">${esc(displayError)}</div>
        <div class="lu-notice-bar${state.notice ? "" : " hidden"}" role="status">${esc(state.notice)}</div>

        <div class="lu-runtime-row">
          <div class="lu-runtime-meta">
            <span class="lu-runtime-item">
              <span class="lu-runtime-label">原生端</span>
              <span class="lu-runtime-value">${st?.nativeConnected ? "在线" : "离线"}</span>
            </span>
            <span class="lu-runtime-item">
              <span class="lu-runtime-label">屏幕</span>
              <span class="lu-runtime-value">${st?.nativeConnected ? (st.screenLocked ? "已锁屏" : "未锁屏") : "--"}</span>
            </span>
            <span class="lu-runtime-item">
              <span class="lu-runtime-label">活跃租约</span>
              <span class="lu-runtime-value">${esc(leaseCount)}</span>
            </span>
            <span class="lu-runtime-item">
              <span class="lu-runtime-label">钥匙串</span>
              <span class="lu-runtime-value">${esc(formatKeychainText(st?.keychainLocked))}</span>
            </span>
          </div>
          <div class="lu-runtime-actions">
            <button type="button" class="btn btn-secondary btn-xs" data-lu-relock${canRelock && !state.relocking ? "" : " disabled"}>${state.relocking ? "回锁中..." : "立即回锁 Mac"}</button>
          </div>
        </div>

        <div>
          <div class="lu-subhead">
            <div>
              <span class="lu-subhead-title">环境只读预检</span>
              <span class="lu-subhead-meta" style="margin-left:8px;">${esc(preflightMeta)}</span>
            </div>
            <button type="button" class="btn btn-secondary btn-xs" data-lu-preflight${state.preflighting ? " disabled" : ""}>${state.preflighting ? "预检中..." : "重新预检"}</button>
          </div>
          <div class="lu-flat-list" role="list">
            ${checks
              .map((check) => {
                const dotCls = check.ok
                  ? "is-ok"
                  : check.status === "unknown" || check.status === "unsupported"
                    ? ""
                    : "is-fail";
                const stateCls = check.ok
                  ? "is-ok"
                  : check.status === "unknown" || check.status === "unsupported"
                    ? ""
                    : "is-fail";
                return `
                  <div class="lu-check-row" role="listitem">
                    <div class="lu-check-main">
                      <span class="lu-check-dot ${dotCls}" aria-hidden="true"></span>
                      <div class="lu-check-text">
                        <div class="lu-check-label">${esc(check.label)}</div>
                        ${check.detail ? `<div class="lu-check-detail">${esc(check.detail)}</div>` : ""}
                      </div>
                    </div>
                    <span class="lu-check-state ${stateCls}">${esc(formatCheckStateText(check))}</span>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>

        <div>
          <div class="lu-subhead">
            <span class="lu-subhead-title">触发策略与时长</span>
          </div>
          <div class="toggle-grid">
            <label class="toggle-row">
              <input type="checkbox" data-lu-field="autoUnlockForAutomations"${d.autoUnlockForAutomations ? " checked" : ""} />
              <div>
                <div class="toggle-title">定时任务自动解锁</div>
                <div class="toggle-desc">执行自动化任务遇锁屏时申请租约，结束释放</div>
              </div>
            </label>
            <label class="toggle-row">
              <input type="checkbox" data-lu-field="autoUnlockForRemoteBrowser"${d.autoUnlockForRemoteBrowser ? " checked" : ""} />
              <div>
                <div class="toggle-title">远程浏览器自动解锁</div>
                <div class="toggle-desc">远程画面或浏览器指令遇锁屏时按需申请并续期</div>
              </div>
            </label>
            <label class="toggle-row">
              <input type="checkbox" data-lu-field="autoUnlockForRemoteChat"${d.autoUnlockForRemoteChat ? " checked" : ""} />
              <div>
                <div class="toggle-title">远程对话自动解锁</div>
                <div class="toggle-desc">经认证的远程会话发消息遇锁屏时自动解锁</div>
              </div>
            </label>
            <label class="toggle-row">
              <input type="checkbox" data-lu-field="relockOnTaskFinish"${d.relockOnTaskFinish ? " checked" : ""} />
              <div>
                <div class="toggle-title">任务结束立即回锁</div>
                <div class="toggle-desc">最后一个活跃租约释放后立即触发系统回锁</div>
              </div>
            </label>
          </div>

          <div class="lu-policy-grid" style="margin-top:10px;">
            <div>
              <label class="lu-field-label" for="luCurtainStyle">防窥遮罩风格</label>
              <select id="luCurtainStyle" class="lu-select" data-lu-field="curtainStyle">
                <option value="black"${d.curtainStyle === "black" ? " selected" : ""}>纯黑防窥</option>
                <option value="wallpaper"${d.curtainStyle === "wallpaper" ? " selected" : ""}>壁纸遮罩</option>
              </select>
            </div>
            <div>
              <label class="lu-field-label" for="luMaxSessionMinutes">单次最长解锁（分钟）</label>
              <input id="luMaxSessionMinutes" class="lu-input" type="number" min="1" max="240" data-lu-field="maxSessionMinutes" value="${esc(d.maxSessionMinutes)}" />
            </div>
            <div>
              <label class="lu-field-label" for="luIdleRelockMinutes">空闲自动回锁（分钟）</label>
              <input id="luIdleRelockMinutes" class="lu-input" type="number" min="1" max="120" data-lu-field="idleRelockMinutes" value="${esc(d.idleRelockMinutes)}" />
            </div>
            <div>
              <label class="lu-field-label" for="luTicketTtlSeconds">票据有效期（秒）</label>
              <input id="luTicketTtlSeconds" class="lu-input" type="number" min="3" max="15" data-lu-field="ticketTtlSeconds" value="${esc(d.ticketTtlSeconds)}" />
            </div>
          </div>

          <div class="lu-save-row" style="margin-top:10px;">
            <span class="lu-dirty-hint">${state.dirty ? "有未保存的更改" : "配置与本机实时同步"}</span>
            <button type="button" class="btn btn-primary btn-sm" data-lu-save${state.saving ? " disabled" : ""}>${state.saving ? "保存中..." : "保存设置"}</button>
          </div>
        </div>

        <details class="lu-commands-details" data-lu-commands-details${state.commandsOpen ? " open" : ""}>
          <summary class="lu-commands-summary">
            <span>安装与一键回滚命令</span>
            <span class="lu-commands-summary-hint">需人工在终端执行 sudo</span>
          </summary>
          <div class="lu-commands-body">
            <div class="lu-commands-note">
              以下命令仅供复制并在本机终端手动审查执行；Agent Workbench 不会静默提权或写入 <code>/Library/Security/SecurityAgentPlugins/</code> 与 <code>authorizationdb</code>。
            </div>
            ${commands
              .map(
                (cmd) => `
                  <div class="lu-cmd-row">
                    <div class="lu-cmd-head">
                      <span class="lu-cmd-label">${esc(cmd.label)}</span>
                      <button type="button" class="btn btn-secondary btn-xs" data-lu-copy-cmd="${esc(cmd.id)}">${state.copiedId === cmd.id ? "已复制" : "复制"}</button>
                    </div>
                    <pre class="lu-cmd-code"><code>${esc(cmd.command)}</code></pre>
                  </div>
                `,
              )
              .join("")}
          </div>
        </details>
      </div>
    `;
  }

  function applyStatus(nextStatus) {
    if (!nextStatus || typeof nextStatus !== "object") return;
    state.status = nextStatus;
    if (nextStatus.config && !state.dirty) {
      state.draft = normalizeConfig(nextStatus.config);
    }
    renderGlobalBanner();
    renderSettingsPanel();
    notifyListeners();
  }

  function applySummary(summary, displayState) {
    if (!summary && !displayState) return;
    const prev = state.status && typeof state.status === "object" ? state.status : {};
    const merged = {
      ...prev,
      ...(summary && typeof summary === "object" ? summary : {}),
      ...(displayState && typeof displayState === "object"
        ? {
            screenLocked:
              displayState.screenLocked !== undefined ? Boolean(displayState.screenLocked) : prev.screenLocked,
            lockedUseActive:
              summary?.lockedUseActive !== undefined
                ? Boolean(summary.lockedUseActive)
                : displayState.lockedUseActive !== undefined
                  ? Boolean(displayState.lockedUseActive)
                  : prev.lockedUseActive,
            keychainLocked:
              summary?.keychainLocked !== undefined
                ? summary.keychainLocked
                : displayState.keychainLocked !== undefined
                  ? displayState.keychainLocked
                  : prev.keychainLocked,
          }
        : {}),
    };
    state.status = merged;
    renderGlobalBanner();
    renderSettingsPanel();
    notifyListeners();
  }

  async function refreshStatus() {
    if (state.loading) return state.status;
    state.loading = true;
    try {
      const data = await requestJson("/api/locked-use/status");
      if (data?.status) {
        state.error = "";
        applyStatus(data.status);
      }
      return data?.status || null;
    } catch (err) {
      state.error = String(err?.message || "读取 Locked Use 状态失败");
      renderSettingsPanel();
      return null;
    } finally {
      state.loading = false;
    }
  }

  async function saveConfig() {
    if (state.saving) return;
    state.saving = true;
    state.error = "";
    renderSettingsPanel();
    try {
      const payload = {
        enabled: Boolean(state.draft.enabled),
        autoUnlockForAutomations: Boolean(state.draft.autoUnlockForAutomations),
        autoUnlockForRemoteBrowser: Boolean(state.draft.autoUnlockForRemoteBrowser),
        autoUnlockForRemoteChat: Boolean(state.draft.autoUnlockForRemoteChat),
        curtainStyle: state.draft.curtainStyle === "wallpaper" ? "wallpaper" : "black",
        maxSessionMinutes: Number(state.draft.maxSessionMinutes),
        idleRelockMinutes: Number(state.draft.idleRelockMinutes),
        ticketTtlSeconds: Number(state.draft.ticketTtlSeconds),
        relockOnTaskFinish: Boolean(state.draft.relockOnTaskFinish),
        virtualDisplayFallback: Boolean(state.draft.virtualDisplayFallback),
      };
      const data = await requestJson("/api/locked-use/config", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      state.dirty = false;
      if (data?.config) state.draft = normalizeConfig(data.config);
      showNotice("已保存 Locked Use 设置并同步至原生端");
      if (data?.status) applyStatus(data.status);
    } catch (err) {
      state.error = String(err?.message || "保存 Locked Use 设置失败");
    } finally {
      state.saving = false;
      renderSettingsPanel();
    }
  }

  async function runPreflight() {
    if (state.preflighting) return;
    state.preflighting = true;
    state.error = "";
    renderSettingsPanel();
    try {
      const data = await requestJson("/api/locked-use/preflight", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (data?.status) applyStatus(data.status);
      showNotice(data?.preflight?.summary || "预检已完成");
    } catch (err) {
      state.error = String(err?.message || "执行预检失败");
    } finally {
      state.preflighting = false;
      renderSettingsPanel();
    }
  }

  async function requestUnlock({ source = "manual", reason = "手动受控解锁" } = {}) {
    state.error = "";
    try {
      const data = await requestJson("/api/locked-use/unlock", {
        method: "POST",
        body: JSON.stringify({ source, reason }),
      });
      if (data?.status) applyStatus(data.status);
      return data;
    } catch (err) {
      if (err?.data?.status) applyStatus(err.data.status);
      return {
        ok: false,
        statusCode: err?.status || 500,
        code: err?.code || "LOCKED_USE_FAILED",
        error: String(err?.message || "受控解锁失败"),
      };
    }
  }

  async function requestRelock(reason = "manual_relock") {
    if (state.relocking) return { ok: false, error: "正在回锁中" };
    state.relocking = true;
    state.error = "";
    renderGlobalBanner();
    renderSettingsPanel();
    try {
      const data = await requestJson("/api/locked-use/relock", {
        method: "POST",
        body: JSON.stringify({ reason }),
      });
      showNotice("已发送立即回锁指令");
      if (data?.status) applyStatus(data.status);
      return data;
    } catch (err) {
      state.error = String(err?.message || "立即回锁失败");
      if (err?.data?.status) applyStatus(err.data.status);
      return {
        ok: false,
        statusCode: err?.status || 500,
        code: err?.code || "LOCKED_USE_RELOCK_FAILED",
        error: state.error,
      };
    } finally {
      state.relocking = false;
      renderGlobalBanner();
      renderSettingsPanel();
    }
  }

  function handleFieldChange(target) {
    const field = target?.getAttribute?.("data-lu-field");
    if (!field) return;
    if (target.type === "checkbox") {
      state.draft[field] = Boolean(target.checked);
    } else if (field === "curtainStyle") {
      state.draft[field] = target.value === "wallpaper" ? "wallpaper" : "black";
    } else {
      state.draft[field] = target.value;
    }
    state.dirty = true;
    const dirtyHint = typeof document !== "undefined" ? document.querySelector(".lu-dirty-hint") : null;
    if (dirtyHint) dirtyHint.textContent = "有未保存的更改";
  }

  function bindGlobalListeners() {
    if (typeof document === "undefined") return;
    document.addEventListener("click", (ev) => {
      const t = ev?.target;
      if (!t || typeof t.closest !== "function") return;
      if (t.closest("[data-lu-banner-relock]") || t.closest("[data-lu-relock]")) {
        void requestRelock("manual_relock");
        return;
      }
      if (t.closest("[data-lu-preflight]")) {
        void runPreflight();
        return;
      }
      if (t.closest("[data-lu-save]")) {
        void saveConfig();
        return;
      }
      const copyBtn = t.closest("[data-lu-copy-cmd]");
      if (copyBtn) {
        const cmdId = copyBtn.getAttribute("data-lu-copy-cmd") || "";
        const commands = Array.isArray(state.status?.commands) ? state.status.commands : DEFAULT_COMMANDS;
        const found = commands.find((c) => c.id === cmdId);
        if (found?.command) {
          void copyText(found.command, cmdId);
        }
      }
    });

    document.addEventListener("change", (ev) => {
      if (ev?.target?.getAttribute?.("data-lu-field")) {
        handleFieldChange(ev.target);
      }
    });

    document.addEventListener("input", (ev) => {
      const target = ev?.target;
      if (target?.getAttribute?.("data-lu-field") && target.type === "number") {
        handleFieldChange(target);
      }
    });

    document.addEventListener(
      "toggle",
      (ev) => {
        const el = ev?.target;
        if (el?.matches?.("[data-lu-commands-details]")) {
          state.commandsOpen = Boolean(el.open);
        }
      },
      true,
    );
  }

  function init() {
    if (state.initialized) return;
    state.initialized = true;
    bindGlobalListeners();
    bindBannerResizeListeners();
    renderGlobalBanner();
    renderSettingsPanel();
  }

  function onOpenTab() {
    init();
    renderSettingsPanel();
    void refreshStatus();
  }

  function getStatus() {
    return state.status ? { ...state.status } : null;
  }

  function isReadyForUnlock() {
    const st = state.status;
    return Boolean(st && st.enabled === true && (st.ready === true || (st.nativeConnected === true && st.pluginInstalled !== false)));
  }

  function onStatusChange(cb) {
    if (typeof cb !== "function") return () => {};
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init, { once: true });
    } else {
      init();
    }
  }

  return {
    init,
    onOpenTab,
    refreshStatus,
    applyStatus,
    applySummary,
    saveConfig,
    runPreflight,
    requestUnlock,
    requestRelock,
    getStatus,
    isReadyForUnlock,
    onStatusChange,
    formatStatusLabel,
    syncTopBannerOffsets,
  };
});
