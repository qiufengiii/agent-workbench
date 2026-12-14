/* ==========================================================================
   Agent Workbench — Inbox Panel (待我处理中心)
   Calm Monochrome Flat List · Zero-dependency Vanilla JS (window.WorkbenchInboxPanel)
   ========================================================================== */

(function () {
  "use strict";

  const TYPE_META = {
    all: { label: "全部", shortLabel: "全部" },
    pending_question: { label: "待回答", shortLabel: "待回答" },
    pending_approval: { label: "待审批", shortLabel: "待审批" },
    mr_attention: { label: "MR 需处理", shortLabel: "MR" },
    member_error: { label: "角色异常", shortLabel: "异常" },
    batch_done: { label: "批次待验收", shortLabel: "批次" },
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
    loading: false,
    loadedOnce: false,
    error: "",
    dismissingIds: new Set(),
    lastSyncedBadge: -1,
    refreshDebounceTimer: null,
    requestSeq: 0,
  };

  function createEmptyCounts() {
    return {
      pending_question: 0,
      pending_approval: 0,
      mr_attention: 0,
      member_error: 0,
      batch_done: 0,
      automation_failed: 0,
    };
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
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
    for (const item of items) {
      if (!item) continue;
      if (Object.prototype.hasOwnProperty.call(counts, item.type)) {
        counts[item.type] += 1;
      }
      if (Object.prototype.hasOwnProperty.call(priorityCounts, item.priority)) {
        priorityCounts[item.priority] += 1;
      }
    }
    return { counts, priorityCounts, total: items.length };
  }

  function applySnapshot(raw) {
    const snap = raw && typeof raw.snapshot === "object" ? raw.snapshot : raw;
    if (!snap || typeof snap !== "object") return;
    const items = Array.isArray(snap.items) ? snap.items.filter(Boolean) : [];
    const computed = recomputeCountsFromItems(items);

    state.items = items;
    state.counts = snap.counts && typeof snap.counts === "object"
      ? { ...createEmptyCounts(), ...snap.counts }
      : computed.counts;
    state.priorityCounts = snap.priorityCounts && typeof snap.priorityCounts === "object"
      ? { critical: 0, high: 0, normal: 0, ...snap.priorityCounts }
      : computed.priorityCounts;
    state.total = Number.isFinite(Number(snap.total)) ? Math.max(0, Number(snap.total)) : computed.total;
    state.loadedOnce = true;
    state.error = "";

    syncNativeBadge(state.total);
    try {
      deps.onCountChange?.(state.total, {
        items: state.items,
        counts: state.counts,
        priorityCounts: state.priorityCounts,
        total: state.total,
      });
    } catch {}
  }

  function getFilteredItems() {
    if (state.filterType === "all") return state.items;
    return state.items.filter((it) => it && it.type === state.filterType);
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
    const titleText = String(item.title || "待处理事项").trim();
    const chatTitle = String(item.chatTitle || item.chatId || "").trim();
    const subtitleText = String(item.subtitle || "").trim();

    const metaParts = [typeMeta.label];
    if (chatTitle && chatTitle !== titleText) {
      metaParts.push(chatTitle);
    }
    if (subtitleText && subtitleText !== titleText && subtitleText !== chatTitle) {
      metaParts.push(subtitleText);
    }
    const metaPlain = metaParts.join(" · ");
    const metaHtml = metaParts
      .map((part) => `<span>${esc(part)}</span>`)
      .join('<span class="inbox-meta-sep" aria-hidden="true">·</span>');

    return `
      <div class="inbox-row is-type-${esc(typeKey)}${isDismissing ? " is-dismissing" : ""}"
        role="button"
        tabindex="0"
        data-inbox-item-id="${esc(item.id)}"
        data-inbox-open="${esc(item.id)}"
        aria-label="${esc(titleText)}">
        <span class="inbox-row-dot is-type-${esc(typeKey)}" aria-hidden="true"></span>
        <div class="inbox-row-main">
          <div class="inbox-row-title">${esc(titleText)}</div>
          <div class="inbox-row-meta" title="${esc(metaPlain)}">${metaHtml}</div>
        </div>
        <div class="inbox-row-aside">
          <button type="button"
            class="inbox-dismiss-btn"
            data-inbox-dismiss="${esc(item.id)}"
            ${isDismissing ? "disabled" : ""}
            title="忽略该事项"
            aria-label="忽略该事项">${isDismissing ? "处理中…" : "忽略"}</button>
          ${ago ? `<time class="inbox-row-time">${esc(ago)}</time>` : ""}
        </div>
      </div>`;
  }

  function renderBodyHtml() {
    if (state.loading && !state.loadedOnce) {
      return `
        <div class="inbox-empty">
          <div class="inbox-empty-text">正在加载待处理事项…</div>
        </div>`;
    }

    if (state.error && !state.items.length) {
      return `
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
          <div class="inbox-empty">
            <div class="inbox-empty-text">「${esc(filterLabel)}」暂无待处理事项</div>
            <button type="button" class="inbox-text-action" data-inbox-filter="all">查看全部 (${state.total})</button>
          </div>`;
      }
      return `
        <div class="inbox-empty">
          <div class="inbox-empty-text">暂无待处理事项</div>
        </div>`;
    }

    return `<div class="inbox-list" role="list">${visibleItems.map(renderItemRowHtml).join("")}</div>`;
  }

  function render() {
    const host = state.hostEl;
    if (!host) return;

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
            <button type="button"
              class="inbox-refresh-btn${state.loading ? " is-loading" : ""}"
              data-inbox-refresh
              ${state.loading ? "disabled" : ""}
              title="刷新待处理列表"
              aria-label="刷新待处理列表">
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
        if (TYPE_META[nextType]) {
          state.filterType = nextType;
          render();
        }
        return;
      }

      if (ev.target.closest("[data-inbox-refresh]")) {
        refresh({ silent: false });
        return;
      }

      // Check dismiss before open so inline row dismiss never triggers navigation
      const dismissBtn = ev.target.closest("[data-inbox-dismiss]");
      if (dismissBtn) {
        ev.stopPropagation();
        const itemId = dismissBtn.getAttribute("data-inbox-dismiss");
        if (itemId) {
          dismissItem(itemId);
        }
        return;
      }

      const openTarget = ev.target.closest("[data-inbox-open]");
      if (openTarget) {
        const itemId = openTarget.getAttribute("data-inbox-open");
        const item = state.items.find((it) => it && it.id === itemId);
        if (item) {
          handleOpenItem(item);
        }
      }
    });

    host.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      if (ev.target.closest("[data-inbox-dismiss]")) return;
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

  function handleOpenItem(item) {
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

  async function dismissItem(itemId) {
    if (!itemId || state.dismissingIds.has(itemId)) return;
    const prevItems = state.items;
    const prevCounts = { ...state.counts };
    const prevPriorityCounts = { ...state.priorityCounts };
    const prevTotal = state.total;

    state.dismissingIds.add(itemId);
    // Optimistic removal
    const nextItems = prevItems.filter((it) => it && it.id !== itemId);
    applySnapshot({ items: nextItems });
    render();

    try {
      const res = await requestApi(`/api/inbox/${encodeURIComponent(itemId)}/dismiss`, {
        method: "POST",
        body: JSON.stringify({ itemId }),
      });
      if (res && (Array.isArray(res.items) || res.snapshot)) {
        applySnapshot(res);
      }
    } catch (err) {
      // Rollback on failure
      state.items = prevItems;
      state.counts = prevCounts;
      state.priorityCounts = prevPriorityCounts;
      state.total = prevTotal;
      syncNativeBadge(state.total);
      try {
        deps.onCountChange?.(state.total, {
          items: state.items,
          counts: state.counts,
          priorityCounts: state.priorityCounts,
          total: state.total,
        });
      } catch {}
      deps.showToast?.(`忽略失败: ${err?.message || err}`, true);
    } finally {
      state.dismissingIds.delete(itemId);
      render();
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
    if (state.refreshDebounceTimer) clearTimeout(state.refreshDebounceTimer);
    state.refreshDebounceTimer = setTimeout(() => {
      state.refreshDebounceTimer = null;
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
      render();
      return;
    }

    if (evType === "inbox_item_dismissed" && ev.itemId) {
      const next = state.items.filter((it) => it && it.id !== ev.itemId);
      applySnapshot({ items: next });
      render();
      return;
    }

    // Trigger debounced silent refresh for relevant domain lifecycle events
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
      scheduleSilentRefresh(280);
    }
  }

  function getSnapshot() {
    return {
      items: state.items,
      counts: { ...state.counts },
      priorityCounts: { ...state.priorityCounts },
      total: state.total,
    };
  }

  function getTotalCount() {
    return state.total;
  }

  function init(nextDeps = {}) {
    deps = { ...deps, ...(nextDeps || {}) };
    return publicApi;
  }

  function renderInto(hostEl) {
    if (hostEl && state.hostEl !== hostEl) {
      state.hostEl = hostEl;
    }
    render();
    if (!state.loadedOnce && !state.loading) {
      refresh({ silent: false });
    }
    return publicApi;
  }

  const publicApi = {
    init,
    renderInto,
    refresh,
    handleEvent,
    getTotalCount,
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
