/* ==========================================================================
   Agent Workbench — Inbox Panel (待我处理中心)
   Calm Monochrome Flat List · Inline Quick Actions · Zero-dependency Vanilla JS
   ========================================================================== */

(function () {
  "use strict";

  const TYPE_META = {
    all: { label: "全部", shortLabel: "全部" },
    pending_question: { label: "待回答", shortLabel: "待回答" },
    pending_approval: { label: "待审批", shortLabel: "待审批" },
    mr_attention: { label: "MR 需处理", shortLabel: "MR" },
    member_error: { label: "角色异常", shortLabel: "异常" },
    batch_done: { label: "批次异常", shortLabel: "批次" },
    automation_failed: { label: "定时失败", shortLabel: "定时" },
  };

  const TYPE_ORDER = [
    "all",
    "pending_question",
    "pending_approval",
    "mr_attention",
    "member_error",
    "batch_done",
    "automation_failed",
  ];

  const HARD_BLOCKING_TYPES = new Set(["pending_question", "pending_approval"]);

  const RISK_LABELS = { critical: "极高风险", high: "高风险", medium: "中风险", low: "低风险" };
  const DECISION_TOAST = { allow_once: "已允许该操作", allow_session: "已在本会话内允许", deny: "已拒绝该操作" };

  const UNDO_BANNER_TTL_MS = 9000;

  const SVG = {
    refresh:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  };

  let deps = {
    api: null,
    onOpenChat: () => {},
    onOpenItem: null,
    onCountChange: () => {},
    showToast: () => {},
    fmtShortAgo: null,
  };

  const state = {
    hostEl: null,
    filterType: "all",
    items: [],
    counts: createEmptyCounts(),
    priorityCounts: { critical: 0, high: 0, normal: 0 },
    total: 0,
    badgeCount: 0,
    dismissedCount: 0,
    loading: false,
    loadedOnce: false,
    error: "",
    dismissingIds: new Set(),
    decidingIds: new Set(),
    batchDismissing: false,
    undoBanner: null, // { ids: string[], label: string, busy: boolean, timer: any }
    lastSyncedBadge: -1,
    refreshDebounceTimer: null,
    requestSeq: 0,
    _dirtyWhileClosed: false,
  };

  function createEmptyCounts() {
    return { pending_question: 0, pending_approval: 0, mr_attention: 0, member_error: 0, batch_done: 0, automation_failed: 0 };
  }

  function isHostAttached(host = state.hostEl) {
    if (!host) return false;
    if (host.isConnected === false) {
      if (host.innerHTML) host.innerHTML = "";
      if (state.hostEl === host) state.hostEl = null;
      return false;
    }
    return true;
  }

  function isInboxOpen() {
    const host = state.hostEl;
    if (!isHostAttached(host)) return false;
    if (host.classList?.contains?.("hidden")) return false;
    if (typeof host.closest === "function" && host.closest(".hidden")) return false;
    return true;
  }

  function hasFiniteNum(val) {
    return val !== undefined && val !== null && val !== "" && Number.isFinite(Number(val));
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function truncate(str, maxLen) {
    const s = String(str ?? "").replace(/\s+/g, " ").trim();
    if (!s) return "";
    return maxLen > 0 && s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
  }

  function isDismissibleItem(item) {
    return Boolean(item && item.id && !HARD_BLOCKING_TYPES.has(String(item.type || "")));
  }

  function isStrongActionItem(item) {
    if (!item || typeof item !== "object") return false;
    return (
      item.type === "pending_question" ||
      item.type === "pending_approval" ||
      item.priority === "critical" ||
      item.priority === "high"
    );
  }

  function defaultFmtShortAgo(ts) {
    const n = Number(ts || 0);
    if (!Number.isFinite(n) || n <= 0) return "";
    const sec = Math.max(0, Math.round((Date.now() - n) / 1000));
    if (sec < 60) return "刚刚";
    const min = Math.round(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr}h`;
    const days = Math.round(hr / 24);
    if (days < 60) return `${days}d`;
    return `${Math.round(days / 30)}mo`;
  }

  function formatAgo(ts) {
    if (!ts) return "";
    try {
      if (typeof deps.fmtShortAgo === "function") {
        return String(deps.fmtShortAgo(ts) || "");
      }
    } catch {}
    return defaultFmtShortAgo(ts);
  }

  async function requestApi(path, opts = {}) {
    if (typeof deps.api === "function") {
      return await deps.api(path, opts);
    }
    const resp = await fetch(path, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  function syncNativeBadge(count) {
    const safeCount = Math.max(0, Math.floor(Number(count) || 0));
    if (safeCount === state.lastSyncedBadge) return;
    state.lastSyncedBadge = safeCount;
    try {
      if (typeof window !== "undefined" && window.webkit?.messageHandlers?.nativeDesktop?.postMessage) {
        window.webkit.messageHandlers.nativeDesktop.postMessage({
          type: "setBadgeCount",
          count: safeCount,
        });
      }
    } catch {}
  }

  function recomputeCountsFromItems(items) {
    const counts = createEmptyCounts();
    const priorityCounts = { critical: 0, high: 0, normal: 0 };
    let badgeCount = 0;
    for (const item of items) {
      if (!item) continue;
      if (Object.prototype.hasOwnProperty.call(counts, item.type)) {
        counts[item.type] += 1;
      }
      if (Object.prototype.hasOwnProperty.call(priorityCounts, item.priority)) {
        priorityCounts[item.priority] += 1;
      }
      if (isStrongActionItem(item)) {
        badgeCount += 1;
      }
    }
    return { counts, priorityCounts, total: items.length, badgeCount };
  }

  function buildSnapshotPayload() {
    return {
      items: state.items,
      counts: { ...state.counts },
      priorityCounts: { ...state.priorityCounts },
      total: state.total,
      badgeCount: state.badgeCount,
      dismissedCount: state.dismissedCount,
    };
  }

  function notifyCountListeners() {
    syncNativeBadge(state.badgeCount);
    try {
      deps.onCountChange?.(state.badgeCount, buildSnapshotPayload());
    } catch {}
  }

  function applySnapshot(raw) {
    const snap = raw && typeof raw.snapshot === "object" ? raw.snapshot : raw;
    if (!snap || typeof snap !== "object") return;
    const items = Array.isArray(snap.items) ? snap.items.filter(Boolean) : [];
    const computed = recomputeCountsFromItems(items);

    state.items = items;
    state.counts =
      snap.counts && typeof snap.counts === "object"
        ? { ...createEmptyCounts(), ...snap.counts }
        : computed.counts;
    state.priorityCounts =
      snap.priorityCounts && typeof snap.priorityCounts === "object"
        ? { critical: 0, high: 0, normal: 0, ...snap.priorityCounts }
        : computed.priorityCounts;
    state.total = hasFiniteNum(snap.total) ? Math.max(0, Number(snap.total)) : computed.total;
    state.badgeCount = hasFiniteNum(snap.badgeCount)
      ? Math.max(0, Number(snap.badgeCount))
      : state.total;
    if (hasFiniteNum(snap.dismissedCount)) {
      state.dismissedCount = Math.max(0, Number(snap.dismissedCount));
    }
    state.loadedOnce = true;
    state.error = "";

    notifyCountListeners();
  }

  function captureStateForRollback() {
    return {
      items: state.items,
      counts: { ...state.counts },
      priorityCounts: { ...state.priorityCounts },
      total: state.total,
      badgeCount: state.badgeCount,
      dismissedCount: state.dismissedCount,
    };
  }

  function restoreStateFromRollback(prev) {
    state.items = prev.items;
    state.counts = prev.counts;
    state.priorityCounts = prev.priorityCounts;
    state.total = prev.total;
    state.badgeCount = prev.badgeCount;
    state.dismissedCount = prev.dismissedCount;
    notifyCountListeners();
  }

  function clearUndoBanner({ rerender = false } = {}) {
    if (state.undoBanner?.timer) {
      clearTimeout(state.undoBanner.timer);
    }
    state.undoBanner = null;
    if (rerender) render();
  }

  function showUndoBanner(ids, label) {
    const cleanIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!cleanIds.length) return;
    clearUndoBanner({ rerender: false });
    const timer = setTimeout(() => {
      clearUndoBanner({ rerender: true });
    }, UNDO_BANNER_TTL_MS);
    state.undoBanner = {
      ids: cleanIds,
      label: String(label || "已忽略"),
      busy: false,
      timer,
    };
  }

  function getFilteredItems() {
    if (state.filterType === "all") return state.items;
    return state.items.filter((it) => it && it.type === state.filterType);
  }

  function getDismissibleVisibleItems() {
    return getFilteredItems().filter(isDismissibleItem);
  }

  function buildQuestionPreviewText(item, titleText) {
    const previews = Array.isArray(item?.meta?.questionsPreview) ? item.meta.questionsPreview : [];
    const first = previews[0];
    if (!first || typeof first !== "object") return "";

    const parts = [];
    const header = truncate(first.header || "", 32);
    const question = truncate(first.question || "", 120);
    if (question && question !== titleText) {
      parts.push(header ? `${header}：${question}` : question);
    } else if (header && header !== titleText) {
      parts.push(header);
    }

    const opts = Array.isArray(first.options) ? first.options.filter(Boolean).slice(0, 4) : [];
    if (opts.length > 0) {
      parts.push(`选项：${opts.join(" / ")}`);
    }

    return parts.join(" · ");
  }

  function buildApprovalMetaAndPreview(item, typeMeta, titleText, chatTitle) {
    const meta = item.meta && typeof item.meta === "object" ? item.meta : {};
    const riskKey = String(meta.risk || "").trim().toLowerCase();
    const riskLabel = RISK_LABELS[riskKey] || riskKey;
    const memberLabel = String(meta.memberLabel || "").trim();
    const toolName = String(meta.tool || "").trim();
    const commandText = String(meta.command || "").trim();
    const reasonText = String(meta.reason || "").trim();

    const metaParts = [typeMeta.label];
    if (chatTitle && chatTitle !== titleText) metaParts.push(chatTitle);
    if (memberLabel) metaParts.push(`@${memberLabel}`);
    if (toolName && !titleText.includes(toolName)) metaParts.push(toolName);
    if (riskLabel) metaParts.push(riskLabel);

    let previewText = "";
    let previewIsCode = false;
    let previewTitle = "";
    if (commandText) {
      previewText = commandText;
      previewIsCode = true;
      previewTitle = reasonText && reasonText !== commandText ? `${commandText} — ${reasonText}` : commandText;
    } else if (reasonText) {
      previewText = reasonText;
      previewTitle = reasonText;
    } else {
      const fallbackSub = String(item.subtitle || "").trim();
      if (fallbackSub && fallbackSub !== titleText && fallbackSub !== chatTitle) {
        metaParts.push(fallbackSub);
      }
    }

    return { metaParts, previewText, previewIsCode, previewTitle };
  }

  function renderFilterTabsHtml() {
    const visibleTypes = TYPE_ORDER.filter((typeKey) => {
      if (typeKey === "all") return true;
      const count = Number(state.counts[typeKey] || 0);
      return count > 0 || state.filterType === typeKey;
    });

    return visibleTypes
      .map((typeKey) => {
        const meta = TYPE_META[typeKey] || { label: typeKey };
        const count = typeKey === "all" ? state.total : Number(state.counts[typeKey] || 0);
        const isActive = state.filterType === typeKey;
        const countText = count > 0 ? `<span class="inbox-tab-count">${count > 99 ? "99+" : count}</span>` : "";
        return `
          <button type="button"
            class="inbox-filter-tab${isActive ? " active" : ""}"
            role="tab"
            data-inbox-filter="${esc(typeKey)}"
            aria-selected="${isActive ? "true" : "false"}"
            aria-pressed="${isActive ? "true" : "false"}">
            <span>${esc(meta.label)}</span>${countText}
          </button>`;
      })
      .join("");
  }

  function renderItemRowHtml(item) {
    const typeKey = String(item.type || "normal");
    const typeMeta = TYPE_META[typeKey] || { label: typeKey || "事项" };
    const ago = formatAgo(item.ts || item.createdAt);
    const isDismissing = state.dismissingIds.has(item.id);
    const isDeciding = state.decidingIds.has(item.id);
    const isBusy = isDismissing || isDeciding;
    const titleText = String(item.title || "待处理事项").trim();
    const chatTitle = String(item.chatTitle || item.chatId || "").trim();
    const subtitleText = String(item.subtitle || "").trim();

    let metaParts = [];
    let previewText = "";
    let previewIsCode = false;
    let previewTitle = "";

    if (typeKey === "pending_approval") {
      const built = buildApprovalMetaAndPreview(item, typeMeta, titleText, chatTitle);
      metaParts = built.metaParts;
      previewText = built.previewText;
      previewIsCode = built.previewIsCode;
      previewTitle = built.previewTitle;
    } else if (typeKey === "pending_question") {
      metaParts.push(typeMeta.label);
      if (chatTitle && chatTitle !== titleText) metaParts.push(chatTitle);
      const memberLabel = String(item.meta?.memberLabel || "").trim();
      if (memberLabel) metaParts.push(`@${memberLabel}`);
      const qCount = Number(item.meta?.questionCount || 0);
      if (qCount > 1) metaParts.push(`共 ${qCount} 题`);
      previewText = buildQuestionPreviewText(item, titleText);
      previewTitle = previewText;
      if (!previewText && subtitleText && subtitleText !== titleText && subtitleText !== chatTitle) {
        metaParts.push(subtitleText);
      }
    } else {
      metaParts.push(typeMeta.label);
      if (chatTitle && chatTitle !== titleText) {
        metaParts.push(chatTitle);
      }
      if (subtitleText && subtitleText !== titleText && subtitleText !== chatTitle) {
        metaParts.push(subtitleText);
      }
    }

    const metaPlain = metaParts.join(" · ");
    const metaHtml = metaParts
      .map((part) => `<span>${esc(part)}</span>`)
      .join('<span class="inbox-meta-sep" aria-hidden="true">·</span>');

    const previewHtml = previewText
      ? `<div class="inbox-row-preview${previewIsCode ? " is-code" : ""}" title="${esc(previewTitle || previewText)}">${esc(previewText)}</div>`
      : "";

    let asideControlsHtml = "";
    const approvalId = String(item.meta?.approvalId || "").trim();
    const canInlineApprove = typeKey === "pending_approval" && Boolean(item.chatId && approvalId);

    if (canInlineApprove) {
      asideControlsHtml = `
        <div class="inbox-inline-actions" role="group" aria-label="权限审批操作">
          <button type="button"
            class="inbox-action-btn is-primary"
            data-inbox-approve-decision="allow_once"
            data-inbox-item-id="${esc(item.id)}"
            ${isDeciding ? "disabled" : ""}>允许</button>
          <button type="button"
            class="inbox-action-btn"
            data-inbox-approve-decision="allow_session"
            data-inbox-item-id="${esc(item.id)}"
            ${isDeciding ? "disabled" : ""}>会话允许</button>
          <button type="button"
            class="inbox-action-btn is-danger"
            data-inbox-approve-decision="deny"
            data-inbox-item-id="${esc(item.id)}"
            ${isDeciding ? "disabled" : ""}>拒绝</button>
        </div>`;
    } else if (isDismissibleItem(item)) {
      asideControlsHtml = `
        <button type="button"
          class="inbox-dismiss-btn"
          data-inbox-dismiss="${esc(item.id)}"
          ${isDismissing ? "disabled" : ""}
          title="忽略"
          aria-label="忽略">${isDismissing ? "处理中…" : "忽略"}</button>`;
    }

    return `
      <div class="inbox-row is-type-${esc(typeKey)}${isBusy ? " is-dismissing" : ""}"
        role="button"
        tabindex="0"
        data-inbox-item-id="${esc(item.id)}"
        data-inbox-open="${esc(item.id)}"
        aria-label="${esc(titleText)}">
        <span class="inbox-row-dot is-type-${esc(typeKey)}" aria-hidden="true"></span>
        <div class="inbox-row-main">
          <div class="inbox-row-title">${esc(titleText)}</div>
          <div class="inbox-row-meta" title="${esc(metaPlain)}">${metaHtml}</div>
          ${previewHtml}
        </div>
        <div class="inbox-row-aside${canInlineApprove ? " is-approval" : ""}">
          ${asideControlsHtml}
          ${ago ? `<time class="inbox-row-time">${esc(ago)}</time>` : ""}
        </div>
      </div>`;
  }

  function renderUndoBannerHtml() {
    const banner = state.undoBanner;
    if (!banner || !Array.isArray(banner.ids) || banner.ids.length === 0) return "";
    return `
      <div class="inbox-undo-bar" role="status" aria-live="polite">
        <span class="inbox-undo-text">${esc(banner.label)}</span>
        <div class="inbox-undo-actions">
          <button type="button"
            class="inbox-undo-btn"
            data-inbox-undo
            ${banner.busy ? "disabled" : ""}>${banner.busy ? "撤销中…" : "撤销"}</button>
          <button type="button"
            class="inbox-undo-close"
            data-inbox-undo-close
            aria-label="关闭提示"
            title="关闭">×</button>
        </div>
      </div>`;
  }

  function renderBodyHtml() {
    const undoHtml = renderUndoBannerHtml();

    if (state.loading && !state.loadedOnce) {
      return `
        ${undoHtml}
        <div class="inbox-empty">
          <div class="inbox-empty-text">加载中…</div>
        </div>`;
    }

    if (state.error && !state.items.length) {
      return `
        ${undoHtml}
        <div class="inbox-empty is-error">
          <div class="inbox-empty-text is-error">加载待处理事项失败：${esc(state.error)}</div>
          <button type="button" class="inbox-text-action" data-inbox-refresh>重试</button>
        </div>`;
    }

    const visibleItems = getFilteredItems();
    if (!visibleItems.length) {
      if (state.filterType !== "all" && state.total > 0) {
        const filterLabel = TYPE_META[state.filterType]?.label || state.filterType;
        return `
          ${undoHtml}
          <div class="inbox-empty">
            <div class="inbox-empty-text">「${esc(filterLabel)}」暂无待处理事项</div>
            <button type="button" class="inbox-text-action" data-inbox-filter="all">查看全部 (${state.total})</button>
          </div>`;
      }
      return `
        ${undoHtml}
        <div class="inbox-empty">
          <div class="inbox-empty-text">暂无待处理事项</div>
        </div>`;
    }

    return `${undoHtml}<div class="inbox-list" role="list">${visibleItems.map(renderItemRowHtml).join("")}</div>`;
  }

  function render() {
    const host = state.hostEl;
    if (!isHostAttached(host)) return;

    const dismissibleVisible = getDismissibleVisibleItems();
    const clearBatchBtnHtml =
      dismissibleVisible.length > 0
        ? `<button type="button"
            class="inbox-header-action"
            data-inbox-dismiss-batch
            ${state.batchDismissing ? "disabled" : ""}
            title="忽略可清理的提醒">
            ${state.batchDismissing ? "清理中…" : "清空已读/提醒"}
          </button>`
        : "";

    host.innerHTML = `
      <section class="inbox-panel" aria-label="待我处理中心">
        <header class="inbox-header">
          <div class="inbox-header-left">
            <h2 class="inbox-header-title">待我处理</h2>
            <div class="inbox-filter-bar" role="tablist" aria-label="按事项类型筛选">
              ${renderFilterTabsHtml()}
            </div>
          </div>
          <div class="inbox-header-right">
            ${clearBatchBtnHtml}
            <button type="button"
              class="inbox-refresh-btn${state.loading ? " is-loading" : ""}"
              data-inbox-refresh
              ${state.loading ? "disabled" : ""}
              title="刷新"
              aria-label="刷新">
              <span class="inbox-refresh-icon" aria-hidden="true">${SVG.refresh}</span>
              <span>${state.loading ? "刷新中…" : "刷新"}</span>
            </button>
          </div>
        </header>
        <div class="inbox-content">
          ${renderBodyHtml()}
        </div>
      </section>`;

    bindHostEvents(host);
  }

  function bindHostEvents(host) {
    if (host.__workbenchInboxBound) return;
    host.__workbenchInboxBound = true;

    host.addEventListener("click", (ev) => {
      const filterBtn = ev.target.closest("[data-inbox-filter]");
      if (filterBtn) {
        const nextType = filterBtn.getAttribute("data-inbox-filter") || "all";
        if (TYPE_META[nextType]) { state.filterType = nextType; render(); }
        return;
      }
      if (ev.target.closest("[data-inbox-refresh]")) { refresh({ silent: false }); return; }
      if (ev.target.closest("[data-inbox-dismiss-batch]")) { ev.stopPropagation(); dismissBatch(); return; }
      if (ev.target.closest("[data-inbox-undo]")) { ev.stopPropagation(); undoLastDismiss(); return; }
      if (ev.target.closest("[data-inbox-undo-close]")) { ev.stopPropagation(); clearUndoBanner({ rerender: true }); return; }
      const approveBtn = ev.target.closest("[data-inbox-approve-decision]");
      if (approveBtn) {
        ev.stopPropagation();
        const decision = approveBtn.getAttribute("data-inbox-approve-decision") || "";
        const itemId = approveBtn.getAttribute("data-inbox-item-id") || "";
        if (decision && itemId) decideApproval(itemId, decision);
        return;
      }
      // Check dismiss before open so inline row dismiss never triggers navigation
      const dismissBtn = ev.target.closest("[data-inbox-dismiss]");
      if (dismissBtn) {
        ev.stopPropagation();
        const itemId = dismissBtn.getAttribute("data-inbox-dismiss");
        if (itemId) dismissItem(itemId);
        return;
      }
      const openTarget = ev.target.closest("[data-inbox-open]");
      if (openTarget) {
        const itemId = openTarget.getAttribute("data-inbox-open");
        const item = state.items.find((it) => it && it.id === itemId);
        if (item) handleOpenItem(item);
      }
    });

    host.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      if (
        ev.target.closest(
          "[data-inbox-dismiss], [data-inbox-approve-decision], [data-inbox-dismiss-batch], [data-inbox-undo], [data-inbox-undo-close], button",
        )
      ) {
        return;
      }
      const openRow = ev.target.closest(".inbox-row[data-inbox-open]");
      if (!openRow) return;
      ev.preventDefault();
      const itemId = openRow.getAttribute("data-inbox-open");
      const item = state.items.find((it) => it && it.id === itemId);
      if (item) {
        handleOpenItem(item);
      }
    });
  }

  function markChatSeenSilently(chatId) {
    const cid = String(chatId || "").trim();
    if (!cid) return;
    Promise.resolve()
      .then(() =>
        requestApi("/api/inbox/seen", {
          method: "POST",
          body: JSON.stringify({ chatId: cid }),
        }),
      )
      .then((res) => {
        if (res && (Array.isArray(res.items) || res.snapshot)) {
          applySnapshot(res);
          render();
        }
      })
      .catch(() => {
        // Silently ignore (e.g. 404 on older backend versions)
      });
  }

  function handleOpenItem(item) {
    if (item?.chatId) {
      markChatSeenSilently(item.chatId);
    }
    try {
      if (typeof deps.onOpenItem === "function") {
        deps.onOpenItem(item);
        return;
      }
      if (typeof deps.onOpenChat === "function") {
        deps.onOpenChat(item.chatId || "", item);
      }
    } catch (err) {
      deps.showToast?.(`跳转处理失败: ${err?.message || err}`, true);
    }
  }

  async function decideApproval(itemId, decision) {
    if (!itemId || state.decidingIds.has(itemId)) return;
    const item = state.items.find((it) => it && it.id === itemId);
    const chatId = String(item?.chatId || item?.meta?.chatId || "").trim();
    const approvalId = String(item?.meta?.approvalId || "").trim();
    if (!item || !chatId || !approvalId) return;
    if (!["allow_once", "allow_session", "deny"].includes(decision)) return;

    const prev = captureStateForRollback();
    state.requestSeq += 1;
    state.decidingIds.add(itemId);

    // Optimistic removal
    const nextItems = prev.items.filter((it) => it && it.id !== itemId);
    const computed = recomputeCountsFromItems(nextItems);
    applySnapshot({
      items: nextItems,
      counts: computed.counts,
      priorityCounts: computed.priorityCounts,
      total: computed.total,
      badgeCount: computed.badgeCount,
    });
    render();

    try {
      await requestApi(
        `/api/chats/${encodeURIComponent(chatId)}/permissions/${encodeURIComponent(approvalId)}/decide`,
        {
          method: "POST",
          body: JSON.stringify({ decision }),
        },
      );
      deps.showToast?.(DECISION_TOAST[decision] || "审批已提交", false);
      scheduleSilentRefresh(200);
    } catch (err) {
      restoreStateFromRollback(prev);
      deps.showToast?.(`审批操作失败: ${err?.message || err}`, true);
    } finally {
      state.decidingIds.delete(itemId);
      render();
    }
  }

  async function dismissItem(itemId) {
    if (!itemId || state.dismissingIds.has(itemId)) return;
    const targetItem = state.items.find((it) => it && it.id === itemId);
    const prev = captureStateForRollback();

    state.requestSeq += 1;
    state.dismissingIds.add(itemId);

    // Optimistic removal
    const nextItems = prev.items.filter((it) => it && it.id !== itemId);
    const computed = recomputeCountsFromItems(nextItems);
    applySnapshot({
      items: nextItems,
      counts: computed.counts,
      priorityCounts: computed.priorityCounts,
      total: computed.total,
      badgeCount: computed.badgeCount,
    });
    render();

    try {
      const res = await requestApi(`/api/inbox/${encodeURIComponent(itemId)}/dismiss`, {
        method: "POST",
        body: JSON.stringify({ itemId }),
      });
      if (res && (Array.isArray(res.items) || res.snapshot)) {
        applySnapshot(res);
      }
      const shortTitle = truncate(targetItem?.title || "该事项", 36);
      showUndoBanner([itemId], `已忽略「${shortTitle}」`);
    } catch (err) {
      restoreStateFromRollback(prev);
      deps.showToast?.(`忽略失败: ${err?.message || err}`, true);
    } finally {
      state.dismissingIds.delete(itemId);
      render();
    }
  }

  async function dismissBatch() {
    if (state.batchDismissing) return;
    const targets = getDismissibleVisibleItems();
    const itemIds = targets.map((it) => it.id).filter(Boolean);
    if (!itemIds.length) return;

    const targetSet = new Set(itemIds);
    const prev = captureStateForRollback();
    state.requestSeq += 1;
    state.batchDismissing = true;

    // Optimistic removal (never touches pending_question / pending_approval)
    const nextItems = prev.items.filter((it) => it && !targetSet.has(it.id));
    const computed = recomputeCountsFromItems(nextItems);
    applySnapshot({
      items: nextItems,
      counts: computed.counts,
      priorityCounts: computed.priorityCounts,
      total: computed.total,
      badgeCount: computed.badgeCount,
    });
    render();

    try {
      const res = await requestApi("/api/inbox/dismiss-batch", {
        method: "POST",
        body: JSON.stringify({ itemIds }),
      });
      if (res && (Array.isArray(res.items) || res.snapshot)) {
        applySnapshot(res);
      }
      const clearedCount = hasFiniteNum(res?.dismissedCount)
        ? Number(res.dismissedCount)
        : itemIds.length;
      showUndoBanner(itemIds, `已清理 ${clearedCount} 条提醒`);
    } catch (err) {
      restoreStateFromRollback(prev);
      deps.showToast?.(`批量清理失败: ${err?.message || err}`, true);
    } finally {
      state.batchDismissing = false;
      render();
    }
  }

  async function undoLastDismiss() {
    const banner = state.undoBanner;
    if (!banner || banner.busy || !Array.isArray(banner.ids) || banner.ids.length === 0) return;

    const idsToRestore = [...banner.ids];
    if (banner.timer) {
      clearTimeout(banner.timer);
      banner.timer = null;
    }
    banner.busy = true;
    state.requestSeq += 1;
    render();

    let latestSnapshot = null;
    let failureCount = 0;
    let firstError = "";

    const results = await Promise.allSettled(
      idsToRestore.map((id) =>
        requestApi(`/api/inbox/${encodeURIComponent(id)}/undismiss`, {
          method: "POST",
          body: JSON.stringify({ itemId: id }),
        }),
      ),
    );

    for (const r of results) {
      if (r.status === "fulfilled") {
        if (r.value && (Array.isArray(r.value.items) || r.value.snapshot)) {
          latestSnapshot = r.value;
        }
      } else {
        failureCount += 1;
        if (!firstError) firstError = r.reason?.message || String(r.reason || "请求失败");
      }
    }

    clearUndoBanner({ rerender: false });
    if (idsToRestore.length === 1 && latestSnapshot) {
      applySnapshot(latestSnapshot);
      render();
    } else {
      await refresh({ silent: true });
    }

    if (failureCount > 0) {
      deps.showToast?.(`撤销忽略失败: ${firstError}`, true);
    }
  }

  async function refresh({ silent = false } = {}) {
    const seq = ++state.requestSeq;
    if (!silent) {
      state.loading = true;
      render();
    }
    try {
      const data = await requestApi("/api/inbox", { method: "GET" });
      if (seq !== state.requestSeq) return getSnapshot();
      applySnapshot(data);
    } catch (err) {
      if (seq !== state.requestSeq) return getSnapshot();
      state.error = err?.message || String(err || "请求失败");
      if (!silent) {
        deps.showToast?.(`刷新待处理中心失败: ${state.error}`, true);
      }
    } finally {
      if (seq === state.requestSeq) {
        state.loading = false;
        render();
      }
    }
    return getSnapshot();
  }

  function scheduleSilentRefresh(delayMs = 260) {
    if (!isInboxOpen()) {
      if (state.refreshDebounceTimer) {
        clearTimeout(state.refreshDebounceTimer);
        state.refreshDebounceTimer = null;
      }
      state._dirtyWhileClosed = true;
      return;
    }
    if (state.refreshDebounceTimer) clearTimeout(state.refreshDebounceTimer);
    state.refreshDebounceTimer = setTimeout(() => {
      state.refreshDebounceTimer = null;
      if (!isInboxOpen()) {
        state._dirtyWhileClosed = true;
        return;
      }
      refresh({ silent: true });
    }, delayMs);
  }

  function handleEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    const evType = String(ev.type || ev.event || "").trim().toLowerCase();

    if (
      evType === "inbox_snapshot" ||
      evType === "inbox_updated" ||
      evType === "inbox" ||
      Array.isArray(ev.items) ||
      ev.snapshot
    ) {
      applySnapshot(ev.payload || ev.data || ev);
      if (isInboxOpen()) render();
      else state._dirtyWhileClosed = true;
      return;
    }

    if (evType === "inbox_item_dismissed" && ev.itemId) {
      const next = state.items.filter((it) => it && it.id !== ev.itemId);
      const computed = recomputeCountsFromItems(next);
      applySnapshot({ items: next, counts: computed.counts, priorityCounts: computed.priorityCounts, total: computed.total, badgeCount: computed.badgeCount });
      if (isInboxOpen()) render();
      else state._dirtyWhileClosed = true;
      return;
    }

    if (evType === "inbox_item_undismissed" || evType === "inbox_batch_dismissed" || evType === "inbox_chat_seen") {
      if (!isInboxOpen()) {
        state._dirtyWhileClosed = true;
        return;
      }
      scheduleSilentRefresh(180);
      return;
    }

    // Only poll GET /api/inbox on domain events while the Inbox view is actually open.
    if (
      evType.includes("chat") ||
      evType.includes("question") ||
      evType.includes("approval") ||
      evType.includes("permission") ||
      evType.includes("batch") ||
      evType.includes("automation") ||
      evType.includes("mr") ||
      evType.includes("member")
    ) {
      if (!isInboxOpen()) {
        state._dirtyWhileClosed = true;
        return;
      }
      scheduleSilentRefresh(280);
    }
  }

  function getSnapshot() {
    return buildSnapshotPayload();
  }

  function getBadgeCount() {
    return state.badgeCount;
  }

  function getTotalCount() {
    return state.badgeCount;
  }

  function init(nextDeps = {}) {
    deps = { ...deps, ...(nextDeps || {}) };
    return publicApi;
  }

  function renderInto(hostEl) {
    if (hostEl && state.hostEl !== hostEl) state.hostEl = hostEl;
    render();
    if (isInboxOpen() && !state.loading) {
      if (!state.loadedOnce) {
        state._dirtyWhileClosed = false;
        refresh({ silent: false });
      } else if (state._dirtyWhileClosed) {
        state._dirtyWhileClosed = false;
        refresh({ silent: true });
      }
    }
    return publicApi;
  }

  const publicApi = {
    init,
    renderInto,
    refresh,
    handleEvent,
    getTotalCount,
    getBadgeCount,
    getSnapshot,
    setFilter(typeKey) {
      if (TYPE_META[typeKey]) {
        state.filterType = typeKey;
        render();
      }
    },
  };

  if (typeof window !== "undefined") {
    window.WorkbenchInboxPanel = publicApi;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.WorkbenchInboxPanel = publicApi;
  }
})();
