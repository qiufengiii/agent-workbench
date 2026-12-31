/* ==========================================================================
   Agent Workbench — Right Resource Workbench & Overview Card Engine
   Zero-dependency Vanilla JS module exposed on window.AgentWorkbench
   ========================================================================== */

(function () {
  "use strict";

  const LS_OVERVIEW_PINNED = "workbench_overview_pinned";
  const LS_WB_WIDTH = "workbench_wb_width";
  const LS_DEVTOOLS_H = "workbench_devtools_h";
  const DEFAULT_WB_WIDTH = 440;
  const NATIVE_ACTIVITY_STALE_TIMEOUT_MS = 65000;

  const WB_SVG = {
    review: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>',
    files: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    folder: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    browser: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
    resources: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
    members: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    pin: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
    dots: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg>',
    dotsH: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.65"/><circle cx="12" cy="12" r="1.65"/><circle cx="19" cy="12" r="1.65"/></svg>',
    search: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    plus: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    close: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    chevRight: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
    chevDown: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    back: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
    forward: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
    reload: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
    inspect: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z"/><path d="M13 13l6 6"/></svg>',
    camera: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
    external: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    doc: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    test: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6"/><path d="M10 3v6.5L4.5 19a2 2 0 0 0 1.7 3h11.6a2 2 0 0 0 1.7-3L14 9.5V3"/></svg>',
    server: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><line x1="6" y1="6.5" x2="6.01" y2="6.5"/><line x1="6" y1="17.5" x2="6.01" y2="17.5"/></svg>',
    image: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    play: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    stop: '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>',
    copy: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    quote: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>',
    trash: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
    panel: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="15" y1="3" x2="15" y2="21"/></svg>',
    panelHide: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><line x1="15" y1="4" x2="15" y2="20"/><path d="M8.5 9.5L11 12L8.5 14.5"/></svg>',
    devtools: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    terminal: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    comment: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    gitBranch: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
    commit: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><line x1="1.05" y1="12" x2="7" y2="12"/><line x1="17.01" y1="12" x2="22.96" y2="12"/></svg>',
    check: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    zoomIn: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>',
    zoomOut: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>',
    softLock: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.8-3 8.8-7 10-4-1.2-7-5.2-7-10V6l7-3z"/><circle cx="12" cy="11" r="2"/></svg>',
    keyboard: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="6" y1="9" x2="6.01" y2="9"/><line x1="10" y1="9" x2="10.01" y2="9"/><line x1="14" y1="9" x2="14.01" y2="9"/><line x1="18" y1="9" x2="18.01" y2="9"/><line x1="8" y1="15" x2="16" y2="15"/></svg>',
  };

  let B = null; // Bridge injected by app.js

  const wb = {
    overviewPinned: loadBool(LS_OVERVIEW_PINNED, true),
    width: loadWidth(LS_WB_WIDTH, DEFAULT_WB_WIDTH),
    activeChatId: "",
    chatStates: new Map(), // chatId -> per-chat workbench state (including per-chat `open`)
    chatSlots: new Map(), // chatId -> per-chat persistent DOM slot { chatId, slotEl, tabbarEl, tabsEl, bodyEl, nonBrowserStageEl, browserPanesHostEl, browserPanes, nonBrowserRenderKey, bodyRenderKey, mountedTerminalHost, browserResizeObserver }
    overviewSig: "",
    overviewMenuOpen: false,
    nativeLastBoundsKey: "",
    nativeVisibleBounds: null,
    nativeCurrentUrlByChat: new Map(), // `${chatId}::${tabId}` (or chatId fallback) -> last navigated url
    pendingSnapshots: new Map(), // requestId -> { resolve, reject, timer }
    pendingNativeCommands: new Map(), // cmdId -> { resolve, reject, timer }
    pendingIframeCommands: new Map(), // cmdId -> { resolve, reject, timer }
    bgIframes: new Map(), // `${chatId}::${bgTabId}` -> { key, chatId, bgTabId, iframe, url, src, proxied, serverId, mirrored, lastRectKey }
    bgHostEl: null,
    bgTabsHydratedChats: new Set(), // chatIds whose server background tabs have been hydrated at least once
    bgTabsHydratingChats: new Map(), // chatId -> { promise, forced, startedAt }
    bgTabsHydrateSeqByChat: new Map(), // chatId -> monotonic seq (cancels stale responses on chat remove / force refresh)
    bgMutationSeq: 1, // monotonic local bg-tab mutation counter (guards force-hydration eviction against in-flight SSE races)
    handledCmdIds: new Set(),
    liveWatchTouchedChats: new Set(),
    activeNativeCmds: new Map(), // cmdId -> { chatId, target, tabId, startTabId, action, startedAt, timer, ... }
    nativeActivityTimeoutMs: NATIVE_ACTIVITY_STALE_TIMEOUT_MS,
    logSeq: 1,
    mutationObserver: null,
    _mutationObserverActive: false,
    dragCleanup: null,
    isDraggingLayout: false,
    tabSeq: 1,
    remoteStream: {
      connected: false,
      activeSession: null,
      displayState: {
        screenLocked: false,
        displayAsleep: false,
        softLockActive: false,
        softLockStyle: "",
        accessibilityGranted: false,
        windowMinimized: false,
      },
      everEnabled: false,
    },
  };

  function getCurrentActiveChatId() {
    if (B?.state?.activeView?.kind === "chat" && B.state.activeView.id) {
      return B.state.activeView.id;
    }
    return wb.activeChatId || "";
  }

  function isChatWorkbenchOpen(chatId = "") {
    const cid = chatId || getCurrentActiveChatId();
    if (!cid) return false;
    return Boolean(wb.chatStates.get(cid)?.open);
  }

  function isWorkbenchVisibleForActiveView() {
    const av = B?.state?.activeView;
    if (av) {
      if (av.kind !== "chat" || !av.id || B?.state?.splitView) return false;
      return isChatWorkbenchOpen(av.id);
    }
    if (B?.state?.splitView) return false;
    return Boolean(wb.activeChatId && isChatWorkbenchOpen(wb.activeChatId));
  }

  function isVisibleWorkbenchForChat(chatId = "") {
    const cid = chatId || wb.activeChatId;
    if (!cid || B?.state?.splitView) return false;
    const av = B?.state?.activeView;
    if (av && (av.kind !== "chat" || av.id !== cid)) return false;
    return wb.activeChatId === cid && isChatWorkbenchOpen(cid);
  }

  function isOpen(chatId = "") {
    if (chatId) return isChatWorkbenchOpen(chatId);
    return isWorkbenchVisibleForActiveView();
  }

  function ensureChatTabsNormalized(cs) {
    if (!cs) return null;
    if (!Array.isArray(cs.tabs) || cs.tabs.length === 0) {
      const launcherId = `tab-${wb.tabSeq++}`;
      cs.tabs = [{ id: launcherId, kind: "launcher", title: "新标签页" }];
      cs.activeTabId = launcherId;
      return cs.tabs[0];
    }
    let active = cs.tabs.find((t) => t && t.id === cs.activeTabId);
    if (!active) {
      cs.tabs = cs.tabs.filter(Boolean);
      if (!cs.tabs.length) {
        const launcherId = `tab-${wb.tabSeq++}`;
        cs.tabs = [{ id: launcherId, kind: "launcher", title: "新标签页" }];
        cs.activeTabId = launcherId;
        return cs.tabs[0];
      }
      active = cs.tabs[0];
      cs.activeTabId = active.id;
    }
    return active;
  }

  function getChatSlot(chatId = "") {
    const cid = String(chatId || wb.activeChatId || "").trim();
    if (!cid) return null;
    const entry = wb.chatSlots.get(cid);
    if (!entry) return null;
    const pane = typeof document !== "undefined" ? document.getElementById("workbenchPane") : null;
    if (pane && entry.slotEl && entry.slotEl.parentNode !== pane) {
      wb.chatSlots.delete(cid);
      return null;
    }
    return entry;
  }

  function getChatSlotEl(chatId = "") {
    return getChatSlot(chatId)?.slotEl || null;
  }

  function queryChatSlot(chatId, selector) {
    const slotEl = getChatSlotEl(chatId);
    return slotEl && typeof slotEl.querySelector === "function" ? slotEl.querySelector(selector) : null;
  }

  function queryChatSlotAll(chatId, selector) {
    const slotEl = getChatSlotEl(chatId);
    return slotEl && typeof slotEl.querySelectorAll === "function" ? slotEl.querySelectorAll(selector) : [];
  }

  function nativeUrlKey(chatId, tabId = "") {
    const cid = String(chatId || "default").trim() || "default";
    const tid = String(tabId || "").trim();
    return tid ? `${cid}::${tid}` : cid;
  }

  function deleteNativeUrlsForChat(chatId) {
    const cid = String(chatId || "").trim();
    if (!cid) return;
    const prefix = `${cid}::`;
    for (const k of [...wb.nativeCurrentUrlByChat.keys()]) {
      if (k === cid || k.startsWith(prefix)) {
        wb.nativeCurrentUrlByChat.delete(k);
      }
    }
  }

  function getBrowserTabs(cs) {
    if (!cs || !Array.isArray(cs.tabs)) return [];
    return cs.tabs.filter((t) => t && t.kind === "browser");
  }

  function getActiveBrowserTab(cs) {
    if (!cs || !Array.isArray(cs.tabs)) return null;
    const cur = cs.tabs.find((t) => t && t.id === cs.activeTabId);
    if (cur?.kind === "browser") return cur;
    if (cs.activeBrowserTabId) {
      const last = cs.tabs.find((t) => t && t.id === cs.activeBrowserTabId && t.kind === "browser");
      if (last) return last;
    }
    return cs.tabs.find((t) => t && t.kind === "browser") || null;
  }

  function getBrowserTabState(cs, tabId = "") {
    if (!cs || !cs.browserTabs) return null;
    const tid = String(tabId || "").trim();
    if (tid && cs.browserTabs.has(tid)) return cs.browserTabs.get(tid);
    return null;
  }

  function ensureBrowserTabState(cs, tabId, overrides = null) {
    if (!cs) return null;
    const tid = String(tabId || "").trim();
    if (!tid) return getActiveOrPendingBrowserTabState(cs);
    if (cs.browserTabs.has(tid)) {
      return cs.browserTabs.get(tid);
    }
    let bt;
    if (cs.browserTabs.size === 0 && cs.pendingBrowserTab) {
      bt = cs.pendingBrowserTab;
      bt.tabId = tid;
      cs.pendingBrowserTab = null;
      if (overrides && typeof overrides === "object") {
        Object.assign(bt, overrides);
      }
    } else {
      bt = createBrowserTabState(cs, tid, overrides || {});
    }
    if (!bt.view) {
      bt.view = createBrowserFacade(cs, () => bt);
    }
    cs.browserTabs.set(tid, bt);
    return bt;
  }

  function getActiveOrPendingBrowserTabState(cs) {
    if (!cs) return null;
    const tab = getActiveBrowserTab(cs);
    if (tab) {
      return ensureBrowserTabState(cs, tab.id);
    }
    if (!cs.pendingBrowserTab) {
      cs.pendingBrowserTab = createBrowserTabState(cs, "");
    }
    return cs.pendingBrowserTab;
  }

  function getBrowserTabView(cs, tabId = "") {
    if (!cs) return null;
    const tid = String(tabId || "").trim();
    if (tid && cs.browserTabs?.has(tid)) {
      return cs.browserTabs.get(tid).view;
    }
    return getActiveOrPendingBrowserTabState(cs)?.view || cs.browser;
  }

  function hasAutoSyncBrowserTab(cs, excludeTabId = "") {
    for (const t of getBrowserTabs(cs)) {
      if (excludeTabId && t.id === excludeTabId) continue;
      const bt = cs.browserTabs?.get(t.id);
      if (bt?.autoSyncBg === true) return true;
    }
    return false;
  }

  function isBlankBrowserTab(cs, tab) {
    if (!cs || !tab || tab.kind !== "browser") return false;
    const bt = cs.browserTabs?.get(tab.id);
    if (!bt) return true;
    return !bt.url && !isViewingBackground(bt.view) && !bt.serversDrawerOpen;
  }

  function getBrowserTabPaneEntry(chatId, tabId = "") {
    const slot = getChatSlot(chatId);
    if (!slot || !slot.browserPanes) return null;
    const cs = wb.chatStates.get(slot.chatId);
    const tid = String(tabId || "").trim() || getActiveBrowserTab(cs)?.id || "";
    if (!tid) return null;
    return slot.browserPanes.get(tid) || null;
  }

  function getBrowserTabPaneEl(chatId, tabId = "") {
    return getBrowserTabPaneEntry(chatId, tabId)?.paneEl || null;
  }

  function queryBrowserPane(chatId, tabId, selector) {
    const paneEl = getBrowserTabPaneEl(chatId, tabId);
    if (paneEl && typeof paneEl.querySelector === "function") {
      const hit = paneEl.querySelector(selector);
      if (hit) return hit;
    }
    const slot = getChatSlot(chatId);
    if (slot?.bodyEl && (slot.browserPanes?.size || 0) <= 1 && typeof slot.bodyEl.querySelector === "function") {
      const directHit = slot.bodyEl.querySelector(selector);
      if (directHit && (!slot.browserPanesHostEl || !slot.browserPanesHostEl.contains?.(directHit))) {
        return directHit;
      }
    }
    return null;
  }

  function queryActiveTabContainer(chatId, selector) {
    const slot = getChatSlot(chatId);
    if (!slot) return null;
    const cs = wb.chatStates.get(slot.chatId);
    const activeTab = cs?.tabs?.find((t) => t && t.id === cs.activeTabId);
    if (activeTab?.kind === "browser") {
      return queryBrowserPane(chatId, activeTab.id, selector);
    }
    if (slot.nonBrowserStageEl && typeof slot.nonBrowserStageEl.querySelector === "function") {
      const hit = slot.nonBrowserStageEl.querySelector(selector);
      if (hit) return hit;
    }
    return queryChatSlot(chatId, selector);
  }

  function queryBrowserPaneAll(chatId, tabId, selector) {
    const paneEl = getBrowserTabPaneEl(chatId, tabId);
    if (paneEl && typeof paneEl.querySelectorAll === "function") {
      const hits = paneEl.querySelectorAll(selector);
      if (hits && hits.length) return hits;
    }
    const slot = getChatSlot(chatId);
    if (slot?.bodyEl && (slot.browserPanes?.size || 0) <= 1 && typeof slot.bodyEl.querySelectorAll === "function") {
      const directHits = [...slot.bodyEl.querySelectorAll(selector)].filter(
        (node) => !slot.browserPanesHostEl || !slot.browserPanesHostEl.contains?.(node),
      );
      if (directHits.length) return directHits;
    }
    return [];
  }

  function disconnectBrowserResizeObserverForPane(paneEntry) {
    if (!paneEntry?.resizeObserver) return;
    try {
      paneEntry.resizeObserver.disconnect();
    } catch {}
    paneEntry.resizeObserver = null;
  }

  function disconnectBrowserResizeObserverForSlot(slot) {
    if (slot?.browserResizeObserver) {
      try {
        slot.browserResizeObserver.disconnect();
      } catch {}
      slot.browserResizeObserver = null;
    }
    if (slot?.browserPanes) {
      for (const paneEntry of slot.browserPanes.values()) {
        disconnectBrowserResizeObserverForPane(paneEntry);
      }
    }
  }

  function ensureBrowserTabPane(slot, tabId) {
    if (!slot || !tabId) return null;
    if (!slot.browserPanes) slot.browserPanes = new Map();
    const existing = slot.browserPanes.get(tabId);
    if (existing?.paneEl && existing.paneEl.parentNode === slot.browserPanesHostEl) {
      return existing;
    }
    if (existing) {
      destroyRemoteStageForPane(existing);
      disconnectBrowserResizeObserverForPane(existing);
      slot.browserPanes.delete(tabId);
    }
    const paneEl = document.createElement("div");
    paneEl.classList.add("wb-browser-tab-pane");
    paneEl.setAttribute("data-wb-browser-tab-pane", tabId);
    if (Array.isArray(slot.legacyAdoptedBrowserNodes) && slot.legacyAdoptedBrowserNodes.length > 0) {
      for (const node of slot.legacyAdoptedBrowserNodes) {
        paneEl.appendChild(node);
      }
      slot.legacyAdoptedBrowserNodes = null;
    }
    if (slot.browserPanesHostEl) {
      slot.browserPanesHostEl.appendChild(paneEl);
    }
    const entry = {
      tabId,
      paneEl,
      renderKey: "",
      viewportMode: "",
      resizeObserver: null,
      savedIframeScroll: null,
      remoteStage: null,
    };
    slot.browserPanes.set(tabId, entry);
    return entry;
  }

  function destroyRemoteStageForPane(entry) {
    if (!entry?.remoteStage) return;
    const inst = entry.remoteStage;
    entry.remoteStage = null;
    try {
      inst.destroy?.();
    } catch {}
  }

  function pauseRemoteStageForPane(entry, { closeAfterMs = 30000 } = {}) {
    if (!entry?.remoteStage) return;
    try {
      entry.remoteStage.pause?.({ closeAfterMs });
    } catch {}
  }

  function pauseRemoteStagesForChat(chatId, { closeAfterMs = 15000 } = {}) {
    const slot = getChatSlot(chatId);
    if (!slot?.browserPanes) return;
    for (const entry of slot.browserPanes.values()) {
      pauseRemoteStageForPane(entry, { closeAfterMs });
    }
  }

  function destroyRemoteStagesForChat(chatId) {
    const slot = getChatSlot(chatId);
    if (!slot?.browserPanes) return;
    for (const entry of slot.browserPanes.values()) {
      destroyRemoteStageForPane(entry);
    }
  }

  function normalizeRemoteDisplayState(raw) {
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

  function shouldShowRemoteModeSwitch(bt) {
    if (isNativeBrowser()) return false;
    return Boolean(wb.remoteStream.connected || wb.remoteStream.everEnabled || bt?.remoteViewMode === "native");
  }

  function isCompactOrTouchViewport() {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    try {
      return Boolean(window.matchMedia("(max-width: 900px), (pointer: coarse)").matches);
    } catch {
      return false;
    }
  }

  function isRemoteNativeStreamActive(bt) {
    if (isNativeBrowser()) return false;
    if (!bt || bt.serversDrawerOpen) return false;
    if (bt.remoteViewMode === "proxy") return false;
    if (bt.remoteViewMode === "native") return true;
    return Boolean(wb.remoteStream.connected && bt.remoteViewAutoPreferred);
  }

  function resolveRemoteBrowserTarget(cs, tab, bt) {
    const b = bt?.view || bt;
    if (isViewingBackground(b)) {
      const bgId = String(bt?.boundBgTabId || getEffectiveBgTabIdForView(b) || "bg-1").trim();
      return { target: "background", tabId: bgId };
    }
    if (bt?.boundBgTabId && !bt?.url) {
      return { target: "background", tabId: String(bt.boundBgTabId).trim() };
    }
    return { target: "foreground", tabId: String(tab?.id || bt?.tabId || "").trim() };
  }

  async function triggerDesktopSoftLock(style = "black") {
    const cleanStyle = style === "wallpaper" ? "wallpaper" : "black";
    let sentViaBridge = false;
    try {
      if (window.webkit?.messageHandlers?.nativeBrowser?.postMessage) {
        window.webkit.messageHandlers.nativeBrowser.postMessage({
          action: "enterSoftLock",
          style: cleanStyle,
        });
        sentViaBridge = true;
      }
    } catch {}
    if (sentViaBridge) {
      B?.showToast?.(cleanStyle === "wallpaper" ? "已开启桌面壁纸托管遮罩" : "已开启纯黑远程托管遮罩");
      return { ok: true, transport: "native_bridge", style: cleanStyle };
    }
    try {
      const payload = { action: "enter", style: cleanStyle };
      if (typeof B?.api === "function") {
        await B.api("/api/native-browser/soft-lock", {
          method: "POST",
          body: JSON.stringify(payload),
        });
      } else if (typeof fetch === "function") {
        const res = await fetch("/api/native-browser/soft-lock", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
      B?.showToast?.(cleanStyle === "wallpaper" ? "已开启桌面壁纸托管遮罩" : "已开启纯黑远程托管遮罩");
      return { ok: true, transport: "http", style: cleanStyle };
    } catch (err) {
      B?.showToast?.(`开启远程托管遮罩失败: ${err?.message || err}`, true);
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function syncRemoteBrowserFrameMeta(chatId, tabId, meta) {
    if (!chatId || !meta || typeof meta !== "object") return;
    const cs = wb.chatStates.get(chatId);
    if (!cs) return;
    const tab = cs.tabs.find((t) => t && t.id === tabId && t.kind === "browser") || null;
    const bt = tab ? cs.browserTabs?.get(tab.id) : null;
    if (!tab || !bt) return;

    const rawUrl = typeof meta.url === "string" ? meta.url.trim() : "";
    const nextUrl = rawUrl ? normalizeNavUrl(rawUrl) || rawUrl : "";
    const nextTitle = typeof meta.title === "string" ? meta.title.trim() : "";
    const hasLoading = meta.loading !== undefined;
    const hasBack = meta.canGoBack !== undefined;
    const hasForward = meta.canGoForward !== undefined;
    const targetInfo = resolveRemoteBrowserTarget(cs, tab, bt);

    if (targetInfo.target === "background") {
      const bgTid = targetInfo.tabId || bt.boundBgTabId || cs.browserShared.activeBgTabId || "bg-1";
      const existing = cs.browserShared?.bgTabs?.get(bgTid) || null;
      if (existing) {
        if (nextUrl) existing.url = nextUrl;
        if (nextTitle) existing.title = nextTitle;
        if (hasLoading) existing.loading = Boolean(meta.loading);
        if (hasBack) existing.canGoBack = Boolean(meta.canGoBack);
        if (hasForward) existing.canGoForward = Boolean(meta.canGoForward);
        syncSharedBgMirror(cs);
      } else {
        if (nextUrl) cs.browserShared.bgUrl = nextUrl;
        if (nextTitle) cs.browserShared.bgTitle = nextTitle;
        if (hasLoading) cs.browserShared.bgLoading = Boolean(meta.loading);
        if (hasBack) cs.browserShared.bgCanGoBack = Boolean(meta.canGoBack);
        if (hasForward) cs.browserShared.bgCanGoForward = Boolean(meta.canGoForward);
      }
      if (nextUrl) tab.url = nextUrl;
    } else {
      if (nextUrl) {
        bt.url = nextUrl;
        tab.url = nextUrl;
      }
      if (nextTitle) bt.title = nextTitle;
      if (hasLoading) bt.loading = Boolean(meta.loading);
      if (hasBack) bt.canGoBack = Boolean(meta.canGoBack);
      if (hasForward) bt.canGoForward = Boolean(meta.canGoForward);
    }

    updateBrowserToolbarInPlace(cs, chatId, { tabId: tab.id, syncBounds: false });
  }

  function mountOrUpdateRemoteStageForPane(chat, cs, tab, paneEntry, bodyEl) {
    if (!chat || !cs || !tab || !paneEntry) return null;
    const bt = ensureBrowserTabState(cs, tab.id);
    if (!isRemoteNativeStreamActive(bt)) {
      destroyRemoteStageForPane(paneEntry);
      return null;
    }
    const stageMod = typeof window !== "undefined" ? window.RemoteBrowserStage : null;
    const hostEl = (bodyEl || paneEntry.paneEl)?.querySelector?.("[data-wb-remote-stage-host]");
    if (!hostEl) return null;
    if (!stageMod || typeof stageMod.create !== "function") {
      if (typeof B?.ensureLazyGroup === "function" && !hostEl.dataset?.wbBrowserLoading) {
        if (hostEl.dataset) hostEl.dataset.wbBrowserLoading = "1";
        void B.ensureLazyGroup("browser").then((res) => { if (hostEl.dataset) delete hostEl.dataset.wbBrowserLoading; if (res?.loaded) mountOrUpdateRemoteStageForPane(chat, cs, tab, paneEntry, bodyEl); });
      }
      return null;
    }

    const resolved = resolveRemoteBrowserTarget(cs, tab, bt);
    wb.remoteStream.everEnabled = true;

    if (paneEntry.remoteStage && !paneEntry.remoteStage.getState?.().destroyed) {
      paneEntry.remoteStage.updateDisplayState?.(wb.remoteStream.displayState, {
        streamConnected: wb.remoteStream.connected,
      });
      paneEntry.remoteStage.updateTarget?.({
        chatId: chat.id,
        target: resolved.target,
        tabId: resolved.tabId,
      });
      paneEntry.remoteStage.resume?.();
      updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id, syncBounds: false });
      return paneEntry.remoteStage;
    }

    destroyRemoteStageForPane(paneEntry);
    paneEntry.remoteStage = stageMod.create(hostEl, {
      chatId: chat.id,
      target: resolved.target,
      tabId: resolved.tabId,
      compactChrome: true,
      imeCollapsed: isCompactOrTouchViewport(),
      streamConnected: wb.remoteStream.connected,
      displayState: wb.remoteStream.displayState,
      onFrameMeta: (meta) => syncRemoteBrowserFrameMeta(chat.id, tab.id, meta),
      onUiStateChange: () => {
        const liveCs = wb.chatStates.get(chat.id);
        if (liveCs) {
          updateBrowserToolbarInPlace(liveCs, chat.id, { tabId: tab.id, syncBounds: false });
        }
      },
      onSwitchToProxy: () => {
        const liveCs = wb.chatStates.get(chat.id);
        const liveBt = liveCs?.browserTabs?.get(tab.id);
        if (!liveBt) return;
        liveBt.remoteViewMode = "proxy";
        destroyRemoteStageForPane(paneEntry);
        if (isVisibleWorkbenchForChat(chat.id) && liveCs.activeTabId === tab.id) {
          renderWorkbenchShell({ forceBody: true });
        }
      },
      onNotice: (msg, isErr = false) => {
        if (msg) B?.showToast?.(msg, Boolean(isErr));
      },
      onSoftLockFallback: async (action, style) => {
        const body = { action: action || "lock_mac", ...(style ? { style } : {}) };
        try {
          if (typeof B?.api === "function") {
            const res = await B.api("/api/native-browser/soft-lock", {
              method: "POST",
              body: JSON.stringify(body),
            });
            if (res && res.ok === false) {
              const errMsg = String(res.error || "Mac 原生客户端暂不可用").trim();
              B?.showToast?.(`锁定 Mac 失败: ${errMsg}`, true);
              return { ok: false, transport: "http", error: errMsg };
            }
            B?.showToast?.("已发送锁定 Mac 指令");
            return res || { ok: true, transport: "http" };
          }
          const resp = await fetch("/api/native-browser/soft-lock", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
            body: JSON.stringify(body),
          });
          if (!resp.ok) {
            let errDetail = `HTTP ${resp.status}`;
            try {
              const data = await resp.json();
              if (data?.error) errDetail = String(data.error);
            } catch {}
            B?.showToast?.(`锁定 Mac 失败: ${errDetail}`, true);
            return { ok: false, transport: "http", status: resp.status, error: errDetail };
          }
          B?.showToast?.("已发送锁定 Mac 指令");
          return { ok: true, transport: "http", status: resp.status };
        } catch (err) {
          const errMsg = String(err?.message || err || "请求失败").trim();
          B?.showToast?.(`锁定 Mac 失败: ${errMsg}`, true);
          return { ok: false, transport: "http", error: errMsg };
        }
      },
      canAutoResume: () => {
        const liveCs = wb.chatStates.get(chat.id);
        const liveBt = liveCs?.browserTabs?.get(tab.id);
        return Boolean(
          liveCs &&
            liveBt &&
            isVisibleWorkbenchForChat(chat.id) &&
            liveCs.activeTabId === tab.id &&
            isRemoteNativeStreamActive(liveBt),
        );
      },
    });
    updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id, syncBounds: false });
    return paneEntry.remoteStage;
  }

  function updateDesktopSoftLockUiInPlace() {
    if (!isNativeBrowser()) return;
    const active = Boolean(wb.remoteStream.displayState.softLockActive);
    for (const slot of wb.chatSlots.values()) {
      if (!slot?.slotEl?.querySelectorAll) continue;
      slot.slotEl.querySelectorAll("[data-wb-softlock-btn]").forEach((btn) => {
        btn.classList?.toggle?.("active", active);
      });
      slot.slotEl.querySelectorAll("[data-wb-softlock-state]").forEach((el) => {
        el.classList?.toggle?.("hidden", !active);
      });
    }
  }

  function onStatusUpdate(statusObj) {
    if (!statusObj || typeof statusObj !== "object") return;
    const wa = statusObj.workbenchActivity && typeof statusObj.workbenchActivity === "object" ? statusObj.workbenchActivity : {};
    const prevConnected = wb.remoteStream.connected;
    const hasConnectedField =
      wa.nativeBrowserStreamConnected !== undefined || statusObj.nativeBrowserStreamConnected !== undefined;
    if (hasConnectedField) {
      wb.remoteStream.connected = Boolean(
        wa.nativeBrowserStreamConnected !== undefined
          ? wa.nativeBrowserStreamConnected
          : statusObj.nativeBrowserStreamConnected,
      );
      if (wb.remoteStream.connected) {
        wb.remoteStream.everEnabled = true;
      }
    }
    if (wa.activeRemoteBrowserSession !== undefined || statusObj.activeRemoteBrowserSession !== undefined) {
      wb.remoteStream.activeSession =
        wa.activeRemoteBrowserSession !== undefined
          ? wa.activeRemoteBrowserSession
          : statusObj.activeRemoteBrowserSession;
    }
    const rawDisplay =
      wa.nativeDisplayState !== undefined
        ? wa.nativeDisplayState
        : statusObj.nativeDisplayState !== undefined
          ? statusObj.nativeDisplayState
          : null;
    if (rawDisplay && typeof rawDisplay === "object") {
      wb.remoteStream.displayState = normalizeRemoteDisplayState(rawDisplay);
    }

    if (isNativeBrowser()) {
      updateDesktopSoftLockUiInPlace();
      return;
    }

    // Propagate status & displayState to all mounted RemoteBrowserStage instances
    for (const [cid, slot] of wb.chatSlots.entries()) {
      const cs = wb.chatStates.get(cid);
      if (!slot?.browserPanes) continue;
      for (const [tid, paneEntry] of slot.browserPanes.entries()) {
        if (paneEntry.remoteStage) {
          paneEntry.remoteStage.updateDisplayState?.(wb.remoteStream.displayState, {
            streamConnected: wb.remoteStream.connected,
          });
        }
        if (cs) {
          updateBrowserToolbarInPlace(cs, cid, { tabId: tid, syncBounds: false });
        }
      }
    }

    // If Mac native stream just came online and active visible remote tab prefers native mode, transition smoothly
    if (!prevConnected && wb.remoteStream.connected) {
      const activeCid = getCurrentActiveChatId();
      if (activeCid && isVisibleWorkbenchForChat(activeCid)) {
        const cs = wb.chatStates.get(activeCid);
        const activeTab = cs?.tabs?.find((t) => t && t.id === cs.activeTabId);
        if (activeTab?.kind === "browser") {
          const bt = cs.browserTabs?.get(activeTab.id);
          const slot = getChatSlot(activeCid);
          const paneEntry = slot?.browserPanes?.get(activeTab.id);
          if (bt && isRemoteNativeStreamActive(bt) && paneEntry?.viewportMode !== "remote-native") {
            renderWorkbenchShell({ forceBody: true });
          }
        }
      }
    }
  }

  function destroyBrowserTabPane(slot, tabId) {
    if (!slot || !tabId || !slot.browserPanes) return;
    const entry = slot.browserPanes.get(tabId);
    if (!entry) return;
    slot.browserPanes.delete(tabId);
    destroyRemoteStageForPane(entry);
    disconnectBrowserResizeObserverForPane(entry);
    entry.renderKey = "";
    entry.viewportMode = "";
    entry.savedIframeScroll = null;
    teardownForegroundBrowserIframes(entry.paneEl);
    try {
      if (entry.paneEl) entry.paneEl.innerHTML = "";
      if (typeof entry.paneEl?.remove === "function") entry.paneEl.remove();
      else if (entry.paneEl?.parentNode) entry.paneEl.parentNode.removeChild(entry.paneEl);
    } catch {}
  }

  function unmountTerminalHostForSlot(slot) {
    if (!slot?.mountedTerminalHost) return;
    try {
      window.WorkbenchTerminalTab?.unmount?.(slot.mountedTerminalHost);
    } catch {}
    slot.mountedTerminalHost = null;
  }

  function fitTerminalForSlot(slot) {
    if (!slot?.mountedTerminalHost) return;
    const hostEl = slot.mountedTerminalHost;
    try {
      window.WorkbenchTerminalTab?.fit?.(hostEl);
    } catch {}
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (slot.mountedTerminalHost !== hostEl) return;
        if (!isVisibleWorkbenchForChat(slot.chatId)) return;
        try {
          window.WorkbenchTerminalTab?.fit?.(hostEl);
        } catch {}
      });
    }
  }

  function teardownForegroundBrowserIframes(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== "function") return;
    const iframes = rootEl.querySelectorAll("[data-wb-browser-iframe]");
    iframes.forEach((iframe) => {
      try {
        iframe.src = "about:blank";
      } catch {}
      try {
        if (typeof iframe.remove === "function") iframe.remove();
        else if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
      } catch {}
    });
  }

  function snapshotForegroundIframeScrollForPane(slot, tabId = "") {
    if (!slot || isNativeBrowser()) return null;
    const pane = typeof document !== "undefined" ? document.getElementById("workbenchPane") : null;
    if (pane?.classList?.contains?.("hidden")) return null;
    if (slot.slotEl?.classList?.contains?.("hidden")) return null;
    if (slot.browserPanesHostEl?.classList?.contains?.("hidden")) return null;
    const cs = wb.chatStates.get(slot.chatId);
    const tid = String(tabId || "").trim() || getActiveBrowserTab(cs)?.id || "";
    const paneEntry = tid ? slot.browserPanes?.get(tid) || null : null;
    if (paneEntry?.paneEl?.classList?.contains?.("hidden")) return null;
    const root = paneEntry?.paneEl || slot.slotEl;
    const iframe = root?.querySelector?.("[data-wb-browser-iframe]");
    if (!iframe?.contentWindow) return null;
    const prevSnap = paneEntry ? paneEntry.savedIframeScroll : slot.savedIframeScroll;
    try {
      const cw = iframe.contentWindow;
      const doc = iframe.contentDocument || cw.document;
      const rawX =
        typeof cw.scrollX === "number"
          ? cw.scrollX
          : typeof cw.pageXOffset === "number"
            ? cw.pageXOffset
            : (doc?.documentElement?.scrollLeft ?? doc?.body?.scrollLeft ?? 0);
      const rawY =
        typeof cw.scrollY === "number"
          ? cw.scrollY
          : typeof cw.pageYOffset === "number"
            ? cw.pageYOffset
            : (doc?.documentElement?.scrollTop ?? doc?.body?.scrollTop ?? 0);
      const x = Number.isFinite(rawX) ? Math.max(0, rawX) : 0;
      const y = Number.isFinite(rawY) ? Math.max(0, rawY) : 0;
      const src = String(iframe.getAttribute?.("src") || iframe.src || "");
      // If a reveal-restore rAF is still pending before layout settled and readback is still 0,0, keep prior snapshot
      if (x === 0 && y === 0 && prevSnap?.pendingRestore && prevSnap.iframe === iframe) {
        return prevSnap;
      }
      const nextSnap = { iframe, src, x, y, pendingRestore: false };
      if (paneEntry) paneEntry.savedIframeScroll = nextSnap;
      else slot.savedIframeScroll = nextSnap;
      return nextSnap;
    } catch {
      // Cross-origin iframe: cannot access contentWindow scroll coordinates
      return null;
    }
  }

  function snapshotForegroundIframeScrollForSlot(slot) {
    if (!slot) return null;
    const cs = wb.chatStates.get(slot.chatId);
    const activeTab = cs?.tabs?.find((t) => t && t.id === cs.activeTabId);
    if (activeTab?.kind === "browser") {
      return snapshotForegroundIframeScrollForPane(slot, activeTab.id);
    }
    return null;
  }

  function restoreForegroundIframeScrollForPane(slot, tabId = "") {
    if (!slot || isNativeBrowser()) return false;
    const cs = wb.chatStates.get(slot.chatId);
    const tid = String(tabId || "").trim() || getActiveBrowserTab(cs)?.id || "";
    const paneEntry = tid ? slot.browserPanes?.get(tid) || null : null;
    const snap = paneEntry ? paneEntry.savedIframeScroll : slot.savedIframeScroll;
    const clearSnap = () => {
      if (paneEntry) paneEntry.savedIframeScroll = null;
      else slot.savedIframeScroll = null;
    };
    const getSnap = () => (paneEntry ? paneEntry.savedIframeScroll : slot.savedIframeScroll);
    if (!snap) return false;
    if (snap.x === 0 && snap.y === 0) {
      clearSnap();
      return false;
    }
    const root = paneEntry?.paneEl || slot.slotEl;
    const iframe = root?.querySelector?.("[data-wb-browser-iframe]");
    if (!iframe || iframe !== snap.iframe || !iframe.contentWindow) {
      clearSnap();
      return false;
    }
    const curSrc = String(iframe.getAttribute?.("src") || iframe.src || "");
    if (snap.src && curSrc && curSrc !== snap.src) {
      clearSnap();
      return false;
    }

    const applyScroll = () => {
      if (!isVisibleWorkbenchForChat(slot.chatId)) return false;
      const pane = typeof document !== "undefined" ? document.getElementById("workbenchPane") : null;
      if (pane?.classList?.contains?.("hidden")) return false;
      if (slot.slotEl?.classList?.contains?.("hidden")) return false;
      if (slot.browserPanesHostEl?.classList?.contains?.("hidden")) return false;
      if (paneEntry?.paneEl?.classList?.contains?.("hidden")) return false;
      const cw = iframe.contentWindow;
      if (!cw) return false;
      try {
        if (typeof cw.scrollTo === "function") {
          cw.scrollTo(snap.x, snap.y);
        } else {
          const doc = iframe.contentDocument || cw.document;
          if (doc?.documentElement) {
            doc.documentElement.scrollLeft = snap.x;
            doc.documentElement.scrollTop = snap.y;
          }
          if (doc?.body) {
            doc.body.scrollLeft = snap.x;
            doc.body.scrollTop = snap.y;
          }
        }
        return true;
      } catch {
        return false;
      }
    };

    snap.pendingRestore = true;
    const appliedNow = applyScroll();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (getSnap() !== snap) return;
        applyScroll();
        requestAnimationFrame(() => {
          if (getSnap() !== snap) return;
          applyScroll();
          snap.pendingRestore = false;
          clearSnap();
        });
      });
    } else {
      snap.pendingRestore = false;
      clearSnap();
    }
    return appliedNow;
  }

  function restoreForegroundIframeScrollForSlot(slot) {
    if (!slot) return false;
    const cs = wb.chatStates.get(slot.chatId);
    const activeTab = cs?.tabs?.find((t) => t && t.id === cs.activeTabId);
    if (activeTab?.kind === "browser") {
      return restoreForegroundIframeScrollForPane(slot, activeTab.id);
    }
    return false;
  }

  function syncActiveChatSlotVisibility(visibleChatId = "") {
    const targetCid = String(visibleChatId || "").trim();
    const pane = typeof document !== "undefined" ? document.getElementById("workbenchPane") : null;
    for (const [cid, slot] of wb.chatSlots.entries()) {
      const shouldShow = Boolean(targetCid && cid === targetCid);
      if (!shouldShow) {
        snapshotForegroundIframeScrollForSlot(slot);
        pauseRemoteStagesForChat(cid, { closeAfterMs: 15000 });
      }
      slot.slotEl?.classList?.toggle?.("hidden", !shouldShow);
      if (!shouldShow && slot.slotEl && typeof slot.slotEl.querySelectorAll === "function") {
        slot.slotEl.querySelectorAll("[data-wb-url-dropdown]").forEach((m) => m.classList?.add?.("hidden"));
        slot.slotEl.querySelectorAll("[data-wb-omni-menu]").forEach((m) => m.classList?.add?.("hidden"));
        slot.slotEl.querySelectorAll("[data-wb-softlock-menu]").forEach((m) => m.classList?.add?.("hidden"));
      }
    }
    if (pane && typeof pane.querySelectorAll === "function") {
      pane.querySelectorAll("[data-wb-chat-slot]").forEach((el) => {
        const cid = el.getAttribute?.("data-wb-chat-slot") || "";
        const shouldShow = Boolean(targetCid && cid === targetCid);
        el.classList?.toggle?.("hidden", !shouldShow);
      });
    }
  }

  function destroyChatSlot(chatId) {
    const cid = String(chatId || "").trim();
    if (!cid) return;
    const slot = wb.chatSlots.get(cid);
    if (!slot) return;
    wb.chatSlots.delete(cid);
    unmountTerminalHostForSlot(slot);
    disconnectBrowserResizeObserverForSlot(slot);
    slot.bodyRenderKey = "";
    slot.nonBrowserRenderKey = "";
    slot.lastBrowserViewportMode = "";
    slot.savedIframeScroll = null;
    slot.legacyAdoptedBrowserNodes = null;
    if (slot.browserPanes) {
      for (const paneEntry of [...slot.browserPanes.values()]) {
        destroyRemoteStageForPane(paneEntry);
        teardownForegroundBrowserIframes(paneEntry.paneEl);
        paneEntry.savedIframeScroll = null;
        paneEntry.renderKey = "";
      }
      slot.browserPanes.clear();
    }
    teardownForegroundBrowserIframes(slot.slotEl);
    try {
      if (slot.tabsEl) slot.tabsEl.innerHTML = "";
      if (slot.nonBrowserStageEl) slot.nonBrowserStageEl.innerHTML = "";
      if (slot.browserPanesHostEl) slot.browserPanesHostEl.innerHTML = "";
      if (slot.bodyEl) slot.bodyEl.innerHTML = "";
    } catch {}
    try {
      if (typeof slot.slotEl?.remove === "function") slot.slotEl.remove();
      else if (slot.slotEl?.parentNode) slot.slotEl.parentNode.removeChild(slot.slotEl);
    } catch {}
  }

  function loadBool(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      if (v === "true") return true;
      if (v === "false") return false;
    } catch {}
    return fallback;
  }

  function loadWidth(key, fallback) {
    try {
      const n = Number(localStorage.getItem(key));
      if (Number.isFinite(n) && n >= 320) return clampWidth(n);
    } catch {}
    return fallback;
  }

  function clampWidth(px) {
    const ws = typeof document !== "undefined" ? document.getElementById("workspaceMain") : null;
    const vw = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
    const wsW = ws && ws.clientWidth > 0 ? ws.clientWidth : Math.max(640, vw - (vw > 900 ? 256 : 0));
    const minChatW = wsW >= 960 ? 340 : 300;
    const minWb = 320;
    const maxW = Math.max(minWb, Math.min(wsW - minChatW, Math.floor(wsW * 0.72)));
    const target = Number.isFinite(Number(px)) ? Number(px) : DEFAULT_WB_WIDTH;
    return Math.max(minWb, Math.min(maxW, Math.round(target)));
  }

  function applyWorkbenchWidth(px, { persist = false, forceNative = false } = {}) {
    const nextW = clampWidth(px);
    wb.width = nextW;
    const ws = document.getElementById("workspaceMain");
    if (ws) ws.style.setProperty("--wb-width", `${nextW}px`);
    if (persist) saveLS(LS_WB_WIDTH, nextW);
    syncNativeBrowserBounds({ force: forceNative });
    return nextW;
  }

  function saveLS(key, val) {
    try {
      localStorage.setItem(key, String(val));
    } catch {}
  }

  function esc(str) {
    return B ? B.esc(str) : String(str ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[m]);
  }

  function stripAnsi(text) {
    return String(text || "").replace(/\x1B\[[0-9;]*[A-Za-z]/g, "");
  }

  function redactSensitiveText(raw, maxChars = 4096) {
    let s = String(raw ?? "");
    if (!s) return "";
    s = s
      .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
      .replace(/\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi, "$1 [REDACTED]")
      .replace(
        /((?:^|[\r\n])\s*(?:Set-Cookie|Cookie|Authorization|X-Api-Key|X-Auth-Token)\s*:\s*)([^\r\n]+)/gi,
        "$1[REDACTED]",
      )
      .replace(/\b(Cookie|Set-Cookie|Authorization)\s*:\s*([^,\r\n}]+)/gi, "$1: [REDACTED]")
      .replace(
        /("(?:authorization|cookie|set-cookie|access_token|accessToken|refresh_token|refreshToken|id_token|idToken|password|secret)"\s*:\s*")([^"]+)(")/gi,
        "$1[REDACTED]$3",
      )
      .replace(
        /([?&](?:token|access_token|refresh_token|id_token|api_key|apikey|secret|password|auth)=)([^&#\s]+)/gi,
        "$1[REDACTED]",
      );
    const cap = Math.max(32, Number(maxChars) || 4096);
    if (s.length <= cap) return s;
    const suffix = "...[truncated]";
    return `${s.slice(0, Math.max(0, cap - suffix.length))}${suffix}`;
  }

  function resolveSnapshotTargetUrl(chat, cs, rawUrl) {
    const targetUrl = normalizeNavUrl(rawUrl);
    if (!targetUrl) return { targetUrl: "", fetchUrl: "" };
    const servers = getChatPreviewServers(chat, cs);
    const srv = matchPreviewServerForUrl(targetUrl, servers);
    if (srv && !srv.portlessActive && srv.localUrl) {
      try {
        const orig = new URL(targetUrl);
        const loc = new URL(srv.localUrl);
        loc.pathname = orig.pathname;
        loc.search = orig.search;
        loc.hash = orig.hash;
        return { targetUrl, fetchUrl: loc.href };
      } catch {}
    }
    return { targetUrl, fetchUrl: targetUrl };
  }

  function isNativeBrowser() {
    return Boolean(window.__WORKBENCH_NATIVE_BROWSER__ && window.webkit?.messageHandlers?.nativeBrowser);
  }

  function isLocalHost() {
    return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(String(location.hostname || "").toLowerCase());
  }

  function loadDevtoolsHeight(fallback = 220) {
    try {
      const n = Number(localStorage.getItem(LS_DEVTOOLS_H));
      if (Number.isFinite(n) && n >= 130 && n <= 600) return Math.round(n);
    } catch {}
    return fallback;
  }

  function postNative(msg, chatId = "") {
    if (!isNativeBrowser()) return false;
    const cid =
      chatId ||
      msg.chatId ||
      wb.activeChatId ||
      (B?.state?.activeView?.kind === "chat" ? B.state.activeView.id : "") ||
      "default";
    try {
      window.webkit.messageHandlers.nativeBrowser.postMessage({ ...msg, chatId: cid });
      return true;
    } catch {
      return false;
    }
  }

  function getChatById(chatId) {
    if (!B || !chatId) return null;
    return (B.state.chats || []).find((c) => c.id === chatId) || null;
  }

  const SHARED_BROWSER_KEYS = [
    "bgUrl",
    "bgTitle",
    "bgLoading",
    "bgCanGoBack",
    "bgCanGoForward",
    "bgBusy",
    "bgBusyCount",
    "bgActionLabel",
    "bgUpdatedAt",
    "bgError",
    "bgTabs",
    "activeBgTabId",
    "bgTabFollowPaused",
    "agentBusy",
    "fgBusyCount",
    "agentActionLabel",
    "consoleLogs",
    "networkLogs",
    "telemetryHydrated",
    "telemetryOutbox",
    "telemetryFlushTimer",
    "lastNavSentSig",
    "lastBgNavSentSig",
  ];

  const PER_TAB_BROWSER_KEYS = [
    "tabId",
    "boundBgTabId",
    "url",
    "title",
    "loading",
    "canGoBack",
    "canGoForward",
    "error",
    "inspectMode",
    "dropdownOpen",
    "serversDrawerOpen",
    "navNonce",
    "autoSyncBg",
    "viewingBackground",
    "bgFollowDetached",
    "bgManualPause",
    "devtoolsOpen",
    "devtoolsTab",
    "devtoolsHeight",
    "consoleFilter",
    "consoleSearch",
    "networkFilter",
    "networkSearch",
    "expandedLogIds",
    "remoteViewMode",
    "remoteViewAutoPreferred",
  ];

  function createBrowserFacade(cs, getTabStateFn) {
    const facade = {};
    for (const key of SHARED_BROWSER_KEYS) {
      Object.defineProperty(facade, key, {
        enumerable: true,
        configurable: true,
        get() {
          return cs.browserShared[key];
        },
        set(v) {
          cs.browserShared[key] = v;
        },
      });
    }
    for (const key of PER_TAB_BROWSER_KEYS) {
      Object.defineProperty(facade, key, {
        enumerable: true,
        configurable: true,
        get() {
          return getTabStateFn()[key];
        },
        set(v) {
          const tabState = getTabStateFn();
          if (key === "autoSyncBg") {
            const next = Boolean(v);
            if (tabState.autoSyncBg && !next) {
              tabState.bgManualPause = true;
            } else if (next) {
              tabState.bgManualPause = false;
            }
            tabState.autoSyncBg = next;
            return;
          }
          tabState[key] = v;
        },
      });
    }
    return facade;
  }

  function createBrowserTabState(cs, tabId = "", overrides = {}) {
    const bt = {
      tabId: String(tabId || ""),
      boundBgTabId: "",
      url: "",
      title: "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: "",
      inspectMode: false,
      dropdownOpen: false,
      serversDrawerOpen: false,
      navNonce: 0,
      autoSyncBg: true,
      viewingBackground: false,
      bgFollowDetached: false,
      bgManualPause: false,
      devtoolsOpen: false,
      devtoolsTab: "console",
      devtoolsHeight: loadDevtoolsHeight(220),
      consoleFilter: "all",
      consoleSearch: "",
      networkFilter: "all",
      networkSearch: "",
      expandedLogIds: new Set(),
      remoteViewMode: "",
      remoteViewAutoPreferred: false,
      nativeHideReason: "",
      freezeFrame: null,
      ...overrides,
    };
    if (cs) {
      bt.view = createBrowserFacade(cs, () => bt);
    }
    return bt;
  }

  function getOrCreateChatState(chatId) {
    if (!wb.chatStates.has(chatId)) {
      const launcherId = `tab-${wb.tabSeq++}`;
      const cs = {
        open: false,
        tabs: [{ id: launcherId, kind: "launcher", title: "新标签页" }],
        activeTabId: launcherId,
        browserTabs: new Map(), // tabId -> BrowserTabState
        activeBrowserTabId: "",
        pendingBrowserTab: null,
        workspaces: [],
        workspacesLoaded: false,
        lastWorkspacePathsSig: "",
        selectedCwd: "",
        diffMode: "working",
        diffView: "unified",
        diffData: null,
        diffLoading: false,
        diffError: "",
        diffCollapsedFiles: new Set(),
        diffSelection: null, // { filePath, anchorIdx, startIdx, endIdx }
        diffComments: [], // { id, filePath, startIdx, endIdx, lineLabel, snippet, comment, createdAt }
        diffDraftComment: null, // { filePath, startIdx, endIdx, editingId, text }
        diffCommentSeq: 1,
        diffCommitOpen: false,
        diffCommitMsg: "",
        diffCommitStageAll: true,
        diffCommitBusy: false,
        diffBranchDropdownOpen: false,
        diffBranches: null,
        diffBranchesLoading: false,
        diffBranchesError: "",
        diffNewBranchName: "",
        diffGitActionBusyPath: "",
        filesShowHidden: false,
        filesSearch: "",
        filesSearchResults: null,
        filesSearchLoading: false,
        filesExpandedDirs: new Set([""]),
        filesDirCache: new Map(), // `${cwd}|${hidden}|${relPath}` -> entries[]
        filesLoadingDirs: new Set(),
        fileCache: new Map(), // path -> { loading, data, error, mdMode, htmlMode, selAnchor, selStart, selEnd, dirShowHidden, dirFilter, dirExpandedDirs, dirChildrenCache }
        resourcesFilter: "all",
        resourcesProcessOpen: false,
        resourcesLoaded: false,
        resourcesLoading: false,
        resourcesList: null, // override/fetched list; falls back to chat.resources
        previewServers: null, // override/fetched list; falls back to chat.previewServers
        previewDetected: null,
        previewDomain: "",
        addResourceOpen: false,
        browserShared: {
          bgUrl: "",
          bgTitle: "",
          bgLoading: false,
          bgCanGoBack: false,
          bgCanGoForward: false,
          bgBusy: false,
          bgBusyCount: 0,
          bgActionLabel: "",
          bgUpdatedAt: 0,
          bgError: "",
          bgTabs: new Map(), // bgTabId -> { tabId, url, title, loading, canGoBack, canGoForward, error, busy, busyCount, actionLabel, updatedAt }
          activeBgTabId: "",
          closedFgTabIds: new Map(), // tabId -> closedAtMs (short-lived tombstone against concurrent hydrate resurrection)
          bgTabFollowPaused: false,
          unreadBgTabIds: new Set(),
          bgNotice: null, // { bgTabId, tabId, url, title, updatedAt }
          dismissedBgNoticeKey: "",
          agentBusy: false,
          fgBusyCount: 0,
          agentActionLabel: "",
          consoleLogs: [],
          networkLogs: [],
          telemetryHydrated: false,
          telemetryOutbox: [],
          telemetryFlushTimer: null,
          lastNavSentSig: "",
          lastBgNavSentSig: "",
        },
        browser: null,
        omniboxQuery: "",
        omniboxActiveIdx: 0,
        omniboxFiles: [],
        omniboxSearching: false,
        omniboxTimer: null,
        lastMembersSig: "",
        lastResSig: "",
        membersView: "messages", // "messages" | "manage"
        membersRoleFilter: "", // "" (all sub-roles) | memberId
        membersQuickTargetId: "",
        roleMsgDrafts: new Map(), // targetKey -> draft text
        roleMsgSending: false,
        roleMsgMeta: null,
        roleMsgScrollTop: 0,
        roleMsgWasAtBottom: true,
        roleMsgPendingHighlightId: "",
      };
      cs.pendingBrowserTab = createBrowserTabState(cs, "");
      cs.browser = createBrowserFacade(cs, () => getActiveOrPendingBrowserTabState(cs));
      wb.chatStates.set(chatId, cs);
    }
    return wb.chatStates.get(chatId);
  }

  function getBgTabRecordForView(b) {
    if (!b || !b.bgTabs || typeof b.bgTabs.get !== "function") return null;
    const boundId = String(b.boundBgTabId || "").trim();
    if (boundId && b.bgTabs.has(boundId)) return b.bgTabs.get(boundId);
    const activeId = String(b.activeBgTabId || "").trim();
    if (!boundId && activeId && b.bgTabs.has(activeId)) return b.bgTabs.get(activeId);
    return null;
  }

  function getEffectiveBgTabIdForView(b) {
    if (!b) return "";
    const boundId = String(b.boundBgTabId || "").trim();
    if (boundId) return boundId;
    return String(b.activeBgTabId || "").trim();
  }

  function getNativeCommandSlotAndTab(bt, fallbackTabId = "") {
    const b = bt?.view || bt;
    const slot = getDisplayedBrowserSlot(b);
    const uiTabId = String(bt?.tabId || fallbackTabId || "").trim();
    if (slot === "background") {
      const bgTabId = String(bt?.boundBgTabId || b?.boundBgTabId || "").trim();
      return { slot: "background", tabId: uiTabId, bgTabId };
    }
    return { slot: "foreground", tabId: uiTabId, bgTabId: "" };
  }

  function isViewingBackground(b) {
    if (!b || !b.viewingBackground) return false;
    const bgRec = getBgTabRecordForView(b);
    const bgUrl = bgRec ? bgRec.url || "" : !b.boundBgTabId ? b.bgUrl || "" : "";
    return Boolean(bgUrl);
  }

  function setBrowserViewingBackground(chatId, nextViewingBg, tabId = "") {
    const cid = String(chatId || "").trim();
    const cs = cid ? wb.chatStates.get(cid) : null;
    if (!cs) return false;
    const bt = tabId && cs.browserTabs?.has(tabId) ? cs.browserTabs.get(tabId) : getActiveOrPendingBrowserTabState(cs);
    if (!bt) return false;
    const b = bt.view;
    const target = Boolean(nextViewingBg);
    const prevSlot = getDisplayedBrowserSlot(b);
    const bgRec = getBgTabRecordForView(b);
    const hasBgUrl = Boolean(bgRec ? bgRec.url : !b.boundBgTabId && b.bgUrl);
    const nextSlot = target && hasBgUrl ? "background" : "foreground";
    if (prevSlot !== nextSlot && bt.inspectMode) {
      resetInspectModeForChat(cid, bt.tabId);
    }
    bt.viewingBackground = target;
    if (prevSlot !== nextSlot) {
      bt.freezeFrame = null;
      if (bt.nativeHideReason === "overlay") {
        syncNativePlaceholderState(cid, bt.tabId, { mode: "overlay", url: getDisplayedBrowserUrl(b) });
      }
    }
    return prevSlot !== nextSlot;
  }

  function getDisplayedBrowserSlot(b) {
    return isViewingBackground(b) ? "background" : "foreground";
  }

  function getDisplayedBrowserUrl(b) {
    if (!b) return "";
    if (!isViewingBackground(b)) return b.url || "";
    const bgRec = getBgTabRecordForView(b);
    return bgRec ? bgRec.url || "" : b.bgUrl || "";
  }

  function getDisplayedBrowserTitle(b) {
    if (!b) return "";
    if (!isViewingBackground(b)) return b.title || "";
    const bgRec = getBgTabRecordForView(b);
    return bgRec ? bgRec.title || "" : !b.boundBgTabId ? b.bgTitle || "" : "";
  }

  function getDisplayedBrowserError(b) {
    if (!b) return "";
    if (!isViewingBackground(b)) return b.error || "";
    const bgRec = getBgTabRecordForView(b);
    return bgRec ? bgRec.error || "" : !b.boundBgTabId ? b.bgError || "" : "";
  }

  function getDisplayedBrowserCanGoBack(b) {
    if (!b) return false;
    if (!isViewingBackground(b)) return Boolean(b.canGoBack);
    const bgRec = getBgTabRecordForView(b);
    return bgRec ? Boolean(bgRec.canGoBack) : Boolean(b.bgCanGoBack);
  }

  function getDisplayedBrowserCanGoForward(b) {
    if (!b) return false;
    if (!isViewingBackground(b)) return Boolean(b.canGoForward);
    const bgRec = getBgTabRecordForView(b);
    return bgRec ? Boolean(bgRec.canGoForward) : Boolean(b.bgCanGoForward);
  }

  function canInspectDisplayedBrowser(chat, cs, tabId = "") {
    const b = getBrowserTabView(cs, tabId);
    const displayedUrl = getDisplayedBrowserUrl(b);
    if (!displayedUrl) return false;
    if (isNativeBrowser()) return true;
    const bt = tabId && cs?.browserTabs?.has(tabId) ? cs.browserTabs.get(tabId) : getActiveOrPendingBrowserTabState(cs);
    if (isRemoteNativeStreamActive(bt)) return false;
    const cid = chat?.id || "";
    if (isViewingBackground(b)) {
      const entry = cid ? getBgIframeEntry(cid, getEffectiveBgTabIdForView(b)) : null;
      if (entry?.src) return isProxiedBrowserSrc(entry.src);
    } else if (cid) {
      const fgIframe = queryBrowserPane(cid, b?.tabId || tabId, "[data-wb-browser-iframe]");
      const fgSrc = String(fgIframe?.getAttribute?.("src") || fgIframe?.src || "");
      if (isProxiedBrowserSrc(fgSrc)) return true;
    }
    const servers = getChatPreviewServers(chat, cs);
    return Boolean(buildIframeSrcForUrl(displayedUrl, servers)?.proxied);
  }

  const CLIENT_NOISY_LOCAL_PORTS = new Set([18765, 18766, 5432, 3306, 6379, 27017, 9222, 9229, 2379, 9090, 9092, 11434, 7890, 7891, 1080, 1087, 8118, 8888]);
  const CLIENT_NOISY_URL_PATH_RE =
    /^\/(?:api|v\d+|graphql|trpc|rpc|health|healthz|ready|readyz|live|livez|ping|status|metrics|debug|pprof|webhook|webhooks|ws|wss|sse|events|stream|socket\.io|actuator|swagger|openapi|internal|admin\/api|__[^/]+|_next|@vite|@fs|@id|@react-refresh|node_modules)(?:\/|$)/i;
  const CLIENT_NOISY_URL_ASSET_RE =
    /\.(?:json|jsonl|xml|txt|log|csv|js|mjs|cjs|ts|tsx|jsx|css|scss|map|ico|svg|png|jpe?g|gif|webp|woff2?|ttf|eot|wasm|gz|br|zip|tar)$/i;
  const CLIENT_NOISY_DOC_NAMES = new Set([
    "agents.md",
    "agents.local.md",
    "claude.md",
    "claude.local.md",
    "gemini.md",
    "codex.md",
    "copilot.md",
    "skill.md",
    "readme.md",
    "readme.mdx",
    "readme.zh.md",
    "readme_cn.md",
    "changelog.md",
    "contributing.md",
    "license.md",
    "task.md",
    "tasks.md",
    "todo.md",
    "checklist.md",
    "notes.md",
    "scratch.md",
    "draft.md",
    "tmp.md",
    "temp.md",
    "debug.md",
    "memory.md",
  ]);
  const CLIENT_NOISY_PATH_SEG_RE = /(?:^|\/)(?:scratch|\.dev-runtime|node_modules|\.git|\.system_generated|\.cache)(?:\/|$)/i;
  const CLIENT_HARD_NOISY_PATH_SEG_RE = /(?:^|\/)(?:\.dev-runtime|node_modules|\.git|\.system_generated|\.cache)(?:\/|$)/i;
  const CLIENT_PREVIEW_DOMAIN_RE = /^https?:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.localhost(?::\d{2,5})?(?:\/|$)/i;
  const CLIENT_NON_TEST_CMD_RE =
    /^(?:(?:[A-Za-z_]\w*=\S+\s+)*)(?:curl|wget|http|grep|egrep|fgrep|rg|git|ls|ll|cat|head|tail|echo|printf|find|fd|lsof|ps|kill|pkill|jq|sed|awk|wc|stat|pwd|which|open|env|printenv)\b/i;

  function isPreviewDomainUrlClient(url) {
    return CLIENT_PREVIEW_DOMAIN_RE.test(String(url || "").trim());
  }

  function isNoisyAutoResourceClient(r) {
    if (!r || typeof r !== "object") return true;
    if (r.pinned || r.manual) return false;
    const source = String(r.source || "auto").trim();
    if (source !== "auto") return false;

    if (r.kind === "browser") {
      const rawUrl = String(r.url || "").trim();
      if (!rawUrl) return true;
      try {
        const u = new URL(rawUrl);
        const host = u.hostname.toLowerCase();
        const port = Number(u.port || 0);
        const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1" || host === "[::1]";
        const isPreview = host.endsWith(".localhost") && host !== "localhost";
        if (isLoopback || isPreview) {
          if (CLIENT_NOISY_URL_PATH_RE.test(u.pathname || "/") || CLIENT_NOISY_URL_ASSET_RE.test(u.pathname || "/")) return true;
        }
        if (isLoopback && ((port && CLIENT_NOISY_LOCAL_PORTS.has(port)) || port >= 49152)) return true;
      } catch {
        return true;
      }
      return false;
    }

    if (r.kind === "doc" || r.kind === "evidence") {
      const p = String(r.path || "").replace(/\\/g, "/");
      if (p) {
        const isExplicitLink = Boolean(r.meta?.explicitFileLink);
        if ((isExplicitLink ? CLIENT_HARD_NOISY_PATH_SEG_RE : CLIENT_NOISY_PATH_SEG_RE).test(p)) return true;
        const base = (p.split("/").pop() || "").toLowerCase();
        if (/\.resolved(?:\.\d+)?$/i.test(base) || /\.metadata\.json$/i.test(base)) return true;
        const noisyExtRe = isExplicitLink ? /\.(?:log|txt|jsonl|tmp|temp|bak|swp)$/i : /\.(?:log|txt|json|jsonl|tmp|temp|bak|swp)$/i;
        if (noisyExtRe.test(base)) return true;
        if (r.kind === "doc" && CLIENT_NOISY_DOC_NAMES.has(base)) return true;
      }
      return false;
    }

    if (r.kind === "test") {
      const cmd = String(r.command || r.title || "").trim();
      if (!cmd) return true;
      const cleaned = cmd.replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/i, "").trim();
      if (CLIENT_NON_TEST_CMD_RE.test(cleaned)) return true;
      if (/^node\s+(?:[^\n]*\s)?(?:-e|--eval|-p|--print|-c|--check)\b/i.test(cleaned)) return true;
      return false;
    }

    return false;
  }

  function getResourceTier(r, runningServerIdSet = null) {
    if (!r || typeof r !== "object") return "secondary";
    if (r.pinned || r.manual) return "primary";
    const source = String(r.source || "auto").trim();
    if (source === "manual" || source === "agent") return "primary";
    if (source === "preview_server") {
      const isUp =
        r.status === "running" ||
        r.status === "starting" ||
        Boolean(runningServerIdSet && r.previewServerId && runningServerIdSet.has(r.previewServerId));
      return isUp ? "primary" : "secondary";
    }
    if (r.meta?.explicitFileLink || ((isDirectoryResource(r) || r.kind === "artifact") && r.tier === "primary")) return "primary";
    if (r.tier === "primary" || r.tier === "secondary") return r.tier;
    if (r.subtype === "mr") return "primary";
    if (r.kind === "evidence" || r.kind === "doc") return "primary";
    if (r.kind === "browser" && (r.subtype === "preview_url" || isPreviewDomainUrlClient(r.url))) return "primary";
    return "secondary";
  }

  function isOverviewWorthyResource(r, runningServerIdSet = null) {
    if (!r || r.hidden || isNoisyAutoResourceClient(r)) return false;
    if (r.pinned || r.manual) return true;
    const source = String(r.source || "auto").trim();
    if (source === "manual" || source === "agent") return true;
    if (source === "preview_server") {
      return (
        r.status === "running" ||
        r.status === "starting" ||
        Boolean(runningServerIdSet && r.previewServerId && runningServerIdSet.has(r.previewServerId))
      );
    }
    if (r.meta?.explicitFileLink || ((isDirectoryResource(r) || r.kind === "artifact") && r.tier === "primary")) return true;
    if (r.subtype === "mr") return true;
    if (r.kind === "evidence") return true;
    if (r.kind === "doc") return true;
    if (r.kind === "browser" && (r.subtype === "preview_url" || isPreviewDomainUrlClient(r.url))) return true;
    return false;
  }

  function getChatResources(chat, cs) {
    const raw = Array.isArray(cs?.resourcesList)
      ? cs.resourcesList
      : Array.isArray(chat?.resources)
        ? chat.resources
        : [];
    return raw.filter((r) => r && !r.hidden && !isNoisyAutoResourceClient(r));
  }

  function getPrimaryChatResources(chat, cs = null) {
    if (!chat || typeof chat !== "object") return [];
    const state = cs || (chat.id ? wb.chatStates.get(chat.id) : null);
    const all = getChatResources(chat, state);
    const servers = getChatPreviewServers(chat, state);
    const runningServerIdSet = new Set(
      servers.filter((s) => s.status === "running" || s.status === "starting").map((s) => s.id),
    );
    return all.filter((r) => isOverviewWorthyResource(r, runningServerIdSet));
  }

  function getPrimaryResourceCount(chat) {
    if (!chat) return 0;
    const targetChat = typeof chat === "string" ? getChatById(chat) : chat;
    if (!targetChat || typeof targetChat !== "object") return 0;
    const count = getPrimaryChatResources(targetChat).length;
    if (count === 0) {
      const cs = targetChat.id ? wb.chatStates.get(targetChat.id) : null;
      const raw = Array.isArray(cs?.resourcesList) ? cs.resourcesList : Array.isArray(targetChat.resources) ? targetChat.resources : [];
      const summaryPrimary = Number(targetChat.resourceSummary?.primaryTotal || 0);
      if (raw.length === 0 && !cs?._resourcesAuthoritative && Number.isFinite(summaryPrimary) && summaryPrimary > 0) return Math.floor(summaryPrimary);
    }
    return count;
  }

  function getChatPreviewServers(chat, cs) {
    if (Array.isArray(cs?.previewServers)) return cs.previewServers;
    if (Array.isArray(chat?.previewServers)) return chat.previewServers;
    return [];
  }

  function getChatPreviewDomain(chat, cs) {
    return String(chat?.previewDomain || cs?.previewDomain || cs?.previewDetected?.boundDomain || "").trim();
  }

  function getChatBoundPreviewUrl(chat, cs) {
    const domain = getChatPreviewDomain(chat, cs);
    if (cs?.previewDetected?.boundUrl && /^https?:\/\//i.test(cs.previewDetected.boundUrl)) {
      return cs.previewDetected.boundUrl;
    }
    if (chat?.previewUrl && /^https?:\/\//i.test(chat.previewUrl)) {
      return chat.previewUrl;
    }
    return domain ? `https://${domain}` : "";
  }

  function getPrimaryCwd(chat, cs) {
    if (cs?.selectedCwd) return cs.selectedCwd;
    if (cs?.workspaces?.length) {
      const primary = cs.workspaces.find((w) => w.isPrimary) || cs.workspaces[0];
      if (primary?.path) return primary.path;
    }
    return chat?.defaultCwd || chat?.members?.find((m) => m.effectiveCwd)?.effectiveCwd || "";
  }

  function looksLikeUrl(raw) {
    const s = String(raw || "").trim();
    if (!s || /\s/.test(s)) return false;
    if (/^https?:\/\//i.test(s)) return Boolean(normalizeNavUrl(s));
    if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#].*)?$/i.test(s)) {
      return Boolean(normalizeNavUrl(s));
    }
    const ipv4Match = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(:\d+)?([/?#].*)?$/);
    if (ipv4Match) {
      const octets = ipv4Match.slice(1, 5).map(Number);
      if (!octets.every((n) => n >= 0 && n <= 255)) return false;
      return Boolean(normalizeNavUrl(s));
    }
    const hostMatch = s.match(/^([a-z0-9-]+(?:\.[a-z0-9-]+)+)(:\d+)?([/?#].*)?$/i);
    if (hostMatch) {
      const labels = hostMatch[1].split(".");
      if (labels.some((lbl) => !lbl || lbl.length > 63 || lbl.startsWith("-") || lbl.endsWith("-"))) {
        return false;
      }
      const tld = labels[labels.length - 1].toLowerCase();
      if (!/^[a-z]{2,}$/.test(tld) && !/^xn--[a-z0-9-]{2,}$/.test(tld)) {
        return false;
      }
      const hasPort = Boolean(hostMatch[2]);
      const hasSuffix = Boolean(hostMatch[3]);
      // Don't mistake source filenames like app.js or styles.css for domains
      const codeExts = new Set([
        "js", "mjs", "cjs", "ts", "tsx", "jsx", "css", "scss", "html", "json", "md", "mdx", "py", "go", "rs", "swift",
        "java", "sh", "yml", "yaml", "txt", "png", "jpg", "svg", "pdf",
        "vue", "svelte", "toml", "ini", "env", "log", "csv", "sql", "c", "cpp", "h", "hpp", "cs", "rb", "php", "kt",
        "dart", "lock", "zip", "tar", "gz", "xml", "wasm", "test", "spec",
      ]);
      if (!hasPort && !hasSuffix && codeExts.has(tld)) return false;
      return Boolean(normalizeNavUrl(s));
    }
    return false;
  }

  function buildGoogleSearchUrl(query) {
    const q = String(query || "").trim();
    if (!q) return "";
    return `https://www.google.com/search?q=${encodeURIComponent(q)}`;
  }

  function resolveBrowserInput(raw) {
    const s = String(raw || "").trim();
    if (!s || /[\r\n\t]/.test(s)) return { url: "", isSearch: false, query: "" };
    // Block dangerous URI schemes without blocking normal search queries like "javascript: what is closure"
    if (!/\s/.test(s) && /^(javascript|vbscript|data|file|blob|about):/i.test(s)) {
      return { url: "", isSearch: false, query: "" };
    }
    if (looksLikeUrl(s)) {
      const navUrl = normalizeNavUrl(s);
      if (navUrl) return { url: navUrl, isSearch: false, query: "" };
    }
    const searchUrl = buildGoogleSearchUrl(s);
    return { url: searchUrl, isSearch: Boolean(searchUrl), query: searchUrl ? s : "" };
  }

  function resolveBrowserInputUrl(raw) {
    return resolveBrowserInput(raw).url;
  }

  function normalizeNavUrl(raw) {
    const s = String(raw || "").trim();
    if (!s || /[\r\n\t]/.test(s)) return "";
    // Block dangerous URI schemes (javascript:, vbscript:, data:, file:, blob:, about:, etc.)
    if (/^(javascript|vbscript|data|file|blob|about):/i.test(s)) return "";
    let candidate = s;
    if (/^https?:\/\//i.test(s)) {
      candidate = s;
    } else if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#].*)?$/i.test(s)) {
      candidate = `http://${s}`;
    } else if (/^[a-z0-9-]+(\.[a-z0-9-]+)+:\d+(?:[/?#]|$)/i.test(s)) {
      candidate = /^[^:]+\.localhost:/i.test(s) ? `http://${s}` : `https://${s}`;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
      // Unknown non-http(s) scheme (not a host:port like foo.bar:8080)
      return "";
    } else {
      candidate = `https://${s}`;
    }
    try {
      const u = new URL(candidate);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      return u.href;
    } catch {
      return "";
    }
  }

  function matchPreviewServerForUrl(url, servers) {
    if (!url || !Array.isArray(servers) || !servers.length) return null;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const hostLower = parsed.hostname.toLowerCase();
    const parsedPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    const isLoopback = ["127.0.0.1", "localhost", "0.0.0.0", "[::1]", "::1"].includes(hostLower);

    for (const srv of servers) {
      if (!srv || (srv.status !== "running" && srv.status !== "starting")) continue;
      // 1. Match bound preview domain directly (e.g. https://<slug>.localhost/...)
      if (srv.domain && hostLower === String(srv.domain).trim().toLowerCase()) {
        return srv;
      }
      // 2. Match srv.url origin (bound https domain or direct http url)
      if (srv.url) {
        try {
          const su = new URL(srv.url);
          const sp = su.port || (su.protocol === "https:" ? "443" : "80");
          if (su.hostname.toLowerCase() === hostLower && String(sp) === String(parsedPort)) {
            return srv;
          }
        } catch {}
      }
      // 3. Match srv.localUrl or loopback port
      if (isLoopback) {
        if (srv.port && String(srv.port) === String(parsedPort)) return srv;
        if (srv.localUrl) {
          try {
            const lu = new URL(srv.localUrl);
            const lp = lu.port || (lu.protocol === "https:" ? "443" : "80");
            if (String(lp) === String(parsedPort)) return srv;
          } catch {}
        }
      }
    }
    return null;
  }

  const PREVIEW_PROXY_PREFIX = "/api/preview-proxy/";
  const BROWSER_PROXY_PREFIX = "/api/browser-proxy/";

  function getCurrentWorkbenchOrigin() {
    try {
      if (typeof window !== "undefined" && window.location && window.location.origin && window.location.origin !== "null") {
        return String(window.location.origin).toLowerCase();
      }
    } catch {}
    return "";
  }

  function isProxiedBrowserSrc(src) {
    const raw = String(src || "").trim();
    if (!raw) return false;
    if (raw.startsWith(PREVIEW_PROXY_PREFIX) || raw.startsWith(BROWSER_PROXY_PREFIX)) return true;
    const selfOrigin = getCurrentWorkbenchOrigin();
    if (selfOrigin && /^https?:\/\//i.test(raw)) {
      try {
        const u = new URL(raw);
        if (u.origin.toLowerCase() === selfOrigin) {
          return u.pathname.startsWith(PREVIEW_PROXY_PREFIX) || u.pathname.startsWith(BROWSER_PROXY_PREFIX);
        }
      } catch {}
    }
    return false;
  }

  function buildBrowserProxyUrl(url) {
    const s = String(url || "").trim();
    if (!s) return "";
    if (s.startsWith(BROWSER_PROXY_PREFIX) || s.startsWith(PREVIEW_PROXY_PREFIX)) {
      return s;
    }
    let u;
    try {
      u = new URL(s);
    } catch {
      return "";
    }
    const scheme = String(u.protocol || "").replace(/:$/, "").toLowerCase();
    if (scheme !== "http" && scheme !== "https") return "";
    if (!u.host) return "";
    const selfOrigin = getCurrentWorkbenchOrigin();
    if (
      selfOrigin &&
      u.origin.toLowerCase() === selfOrigin &&
      (u.pathname.startsWith(BROWSER_PROXY_PREFIX) || u.pathname.startsWith(PREVIEW_PROXY_PREFIX))
    ) {
      return `${u.pathname}${u.search || ""}${u.hash || ""}`;
    }
    const hostPort = u.host.replace(/\[/g, "%5B").replace(/\]/g, "%5D");
    const pathPart = u.pathname && u.pathname.startsWith("/") ? u.pathname : "/";
    return `${BROWSER_PROXY_PREFIX}${scheme}/${hostPort}${pathPart}${u.search || ""}${u.hash || ""}`;
  }

  function decodeBrowserProxyUrl(rawHref) {
    const s = String(rawHref || "").trim();
    if (!s) return "";
    let pathAndRest = "";
    if (s.startsWith(BROWSER_PROXY_PREFIX)) {
      pathAndRest = s;
    } else if (/^https?:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        const selfOrigin = getCurrentWorkbenchOrigin();
        if (selfOrigin && u.origin.toLowerCase() !== selfOrigin) return "";
        if (!u.pathname.startsWith(BROWSER_PROXY_PREFIX)) return "";
        pathAndRest = `${u.pathname}${u.search || ""}${u.hash || ""}`;
      } catch {
        return "";
      }
    } else {
      return "";
    }

    const tail = pathAndRest.slice(BROWSER_PROXY_PREFIX.length);
    const slashIdx = tail.indexOf("/");
    if (slashIdx <= 0) return "";
    const scheme = tail.slice(0, slashIdx).toLowerCase();
    if (scheme !== "http" && scheme !== "https") return "";
    const afterScheme = tail.slice(slashIdx + 1);
    if (!afterScheme) return "";

    const sepMatch = afterScheme.match(/[/?#]/);
    const sepIdx = sepMatch ? sepMatch.index : -1;
    const rawHostPort = sepIdx >= 0 ? afterScheme.slice(0, sepIdx) : afterScheme;
    if (!rawHostPort) return "";
    let rest = sepIdx >= 0 ? afterScheme.slice(sepIdx) : "/";
    if (!rest.startsWith("/")) {
      rest = `/${rest}`;
    }

    let hostPort = "";
    try {
      hostPort = decodeURIComponent(rawHostPort);
    } catch {
      return "";
    }
    if (!hostPort || /[\s/\\@#?]/.test(hostPort)) return "";
    try {
      const parsed = new URL(`${scheme}://${hostPort}${rest}`);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      return parsed.href;
    } catch {
      return "";
    }
  }

  function extractProxiedUrlFromIframe(iframe) {
    if (!iframe) return "";
    try {
      const loc = iframe.contentWindow?.location;
      if (!loc) return "";
      const pathname = String(loc.pathname || "");
      if (pathname.startsWith(BROWSER_PROXY_PREFIX)) {
        return decodeBrowserProxyUrl(`${pathname}${loc.search || ""}${loc.hash || ""}`);
      }
      if (loc.href) {
        return decodeBrowserProxyUrl(loc.href);
      }
    } catch {}
    return "";
  }

  function buildIframeSrcForUrl(url, servers) {
    if (!url) return "";
    const raw = String(url).trim();
    if (!raw) return "";

    // Self-pointing protection: avoid double-wrapping workbench's own proxy paths
    const selfOrigin = getCurrentWorkbenchOrigin();
    let selfProxyPath = "";
    if (raw.startsWith(PREVIEW_PROXY_PREFIX) || raw.startsWith(BROWSER_PROXY_PREFIX)) {
      selfProxyPath = raw;
    } else if (selfOrigin && /^https?:\/\//i.test(raw)) {
      try {
        const parsed = new URL(raw);
        if (
          parsed.origin.toLowerCase() === selfOrigin &&
          (parsed.pathname.startsWith(PREVIEW_PROXY_PREFIX) || parsed.pathname.startsWith(BROWSER_PROXY_PREFIX))
        ) {
          selfProxyPath = `${parsed.pathname}${parsed.search || ""}${parsed.hash || ""}`;
        }
      } catch {}
    }
    if (selfProxyPath) {
      if (selfProxyPath.startsWith(PREVIEW_PROXY_PREFIX)) {
        const rest = selfProxyPath.slice(PREVIEW_PROXY_PREFIX.length);
        const rawSid = rest.split(/[/?#]/)[0] || "";
        let sid = rawSid;
        try {
          sid = decodeURIComponent(rawSid);
        } catch {}
        const matchedById = Array.isArray(servers) ? servers.find((s) => s && String(s.id) === sid) || null : null;
        return {
          src: selfProxyPath,
          proxied: true,
          proxyKind: "preview-proxy",
          server: matchedById,
        };
      }
      return {
        src: selfProxyPath,
        proxied: true,
        proxyKind: "browser-proxy",
        server: null,
      };
    }

    const srv = matchPreviewServerForUrl(raw, servers);
    if (srv) {
      try {
        const u = new URL(raw);
        const pathPart = u.pathname && u.pathname.startsWith("/") ? u.pathname : "/";
        return {
          src: `${PREVIEW_PROXY_PREFIX}${encodeURIComponent(srv.id)}${pathPart}${u.search || ""}${u.hash || ""}`,
          proxied: true,
          proxyKind: "preview-proxy",
          server: srv,
        };
      } catch {
        // fall through to generic browser proxy
      }
    }

    const proxySrc = buildBrowserProxyUrl(raw);
    if (proxySrc) {
      return {
        src: proxySrc,
        proxied: true,
        proxyKind: "browser-proxy",
        server: null,
      };
    }

    return { src: raw, proxied: false, proxyKind: "", server: null };
  }

  // ==================== Native WKWebView Visibility & Bounds Sync ====================

  const OVERLAY_INTERSECT_MARGIN_PX = 4;
  const OVERLAY_PLACEHOLDER_TEXT = "弹层展开中，浏览器视图已暂时避让";
  const LOCAL_OVERLAY_SELECTORS = [
    ".popover-menu:not(.hidden)",
    ".sc-popover:not(.hidden)",
    ".sidebar-ctx-menu:not(.hidden)",
    "[data-t3-popover]:not(.hidden)",
    "[data-slash-popover]:not(.hidden)",
    "[data-mention-popover]:not(.hidden)",
    "[data-queue-popover]:not(.hidden)",
    "[data-cp-hash-popover]:not(.hidden)",
    "[data-cp-chip-popover]:not(.hidden)",
    ".wb-ov-menu:not(.hidden)",
  ];

  function rectsIntersectWithMargin(a, b, margin = OVERLAY_INTERSECT_MARGIN_PX) {
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const aw = Number(a.width);
    const ah = Number(a.height);
    const bw = Number(b.width);
    const bh = Number(b.height);
    if (!Number.isFinite(aw) || !Number.isFinite(ah) || !Number.isFinite(bw) || !Number.isFinite(bh)) return false;
    if (aw <= 0 || ah <= 0 || bw <= 0 || bh <= 0) return false;
    const al = Number(a.left);
    const at = Number(a.top);
    const bl = Number(b.left);
    const bt = Number(b.top);
    if (!Number.isFinite(al) || !Number.isFinite(at) || !Number.isFinite(bl) || !Number.isFinite(bt)) return false;
    const ar = a.right != null && Number.isFinite(Number(a.right)) ? Number(a.right) : al + aw;
    const ab = a.bottom != null && Number.isFinite(Number(a.bottom)) ? Number(a.bottom) : at + ah;
    const br = b.right != null && Number.isFinite(Number(b.right)) ? Number(b.right) : bl + bw;
    const bb = b.bottom != null && Number.isFinite(Number(b.bottom)) ? Number(b.bottom) : bt + bh;
    const m = Number.isFinite(Number(margin)) ? Math.max(0, Number(margin)) : 0;
    return al < br + m && ar > bl - m && at < bb + m && ab > bt - m;
  }

  function hasIntersectingElement(elements, viewportRect, margin = OVERLAY_INTERSECT_MARGIN_PX) {
    if (!elements || !elements.length) return false;
    const hasValidViewport =
      Boolean(viewportRect) &&
      typeof viewportRect === "object" &&
      Number.isFinite(Number(viewportRect.width)) &&
      Number.isFinite(Number(viewportRect.height)) &&
      Number(viewportRect.width) > 0 &&
      Number(viewportRect.height) > 0;
    if (!hasValidViewport) return true;
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (!el) continue;
      if (typeof el.getBoundingClientRect !== "function") return true;
      const rect = el.getBoundingClientRect();
      if (!rect || typeof rect !== "object") return true;
      const rw = Number(rect.width);
      const rh = Number(rect.height);
      if (!Number.isFinite(rw) || !Number.isFinite(rh)) return true;
      if (rw <= 0 || rh <= 0) continue;
      if (rectsIntersectWithMargin(rect, viewportRect, margin)) return true;
    }
    return false;
  }

  function queryOverlayElements(root, selector) {
    if (!root) return [];
    if (typeof root.querySelectorAll === "function") return root.querySelectorAll(selector) || [];
    if (typeof root.querySelector === "function") {
      const one = root.querySelector(selector);
      return one ? [one] : [];
    }
    return [];
  }

  function hasFullscreenBlockingOverlayOpen() {
    if (document.querySelector(".modal-backdrop:not(.hidden)")) return true;
    if (document.querySelector(".cref-modal-backdrop:not(.hidden)")) return true;
    if (document.querySelector("#t3ImageLightbox:not(.hidden)")) return true;
    if (document.querySelector(".cp-overlay:not(.hidden)")) return true;
    return false;
  }

  function hasBlockingOverlayOpen(chatId = "", viewportRect = null) {
    if (document.visibilityState === "hidden") return true;
    if (hasFullscreenBlockingOverlayOpen()) return true;
    for (let i = 0; i < LOCAL_OVERLAY_SELECTORS.length; i++) {
      if (hasIntersectingElement(queryOverlayElements(document, LOCAL_OVERLAY_SELECTORS[i]), viewportRect)) {
        return true;
      }
    }
    const activeCid = chatId || wb.activeChatId;
    const activeSlot = getChatSlot(activeCid);
    if (
      activeSlot?.tabbarEl &&
      hasIntersectingElement(queryOverlayElements(activeSlot.tabbarEl, ".wb-browser-dropdown:not(.hidden)"), viewportRect)
    ) {
      return true;
    }
    const activePane = getBrowserTabPaneEl(activeCid);
    if (
      activePane &&
      hasIntersectingElement(queryOverlayElements(activePane, ".wb-browser-dropdown:not(.hidden)"), viewportRect)
    ) {
      return true;
    }
    if (activeSlot?.bodyEl && (activeSlot.browserPanes?.size || 0) <= 1) {
      const bodyDrops = queryOverlayElements(activeSlot.bodyEl, ".wb-browser-dropdown:not(.hidden)");
      const directDrops = [];
      for (let i = 0; i < bodyDrops.length; i++) {
        const drop = bodyDrops[i];
        if (drop && (!activeSlot.browserPanesHostEl || !activeSlot.browserPanesHostEl.contains?.(drop))) {
          directDrops.push(drop);
        }
      }
      if (hasIntersectingElement(directDrops, viewportRect)) {
        return true;
      }
    }
    return false;
  }

  function isFreezeFrameMatch(bt, ff, displaySlot, bgTabId, targetUrl) {
    if (!bt || !ff || typeof ff !== "object") return false;
    if (typeof ff.dataUrl !== "string" || !ff.dataUrl.startsWith("data:image/")) return false;
    const ffSlot = String(ff.displaySlot || "").trim();
    if (ffSlot && displaySlot && ffSlot !== displaySlot) return false;
    if (displaySlot === "background") {
      const ffBgId = String(ff.bgTabId || "").trim();
      const wantBgId = String(bgTabId || "").trim();
      if (ffBgId && wantBgId && ffBgId !== wantBgId) return false;
    }
    const ffUrl = String(ff.url || "").trim();
    const wantUrl = String(targetUrl || "").trim();
    if (ffUrl && wantUrl && ffUrl !== wantUrl) {
      const normFf = normalizeNavUrl(ffUrl);
      const normWant = normalizeNavUrl(wantUrl);
      if (!normFf || !normWant || normFf !== normWant) return false;
    }
    return true;
  }

  function clearBrowserTabFreezeFrame(bt, { resetReason = false } = {}) {
    if (!bt) return;
    bt.freezeFrame = null;
    if (resetReason) bt.nativeHideReason = "";
  }

  function clearBgFreezeFramesForTab(
    chatId,
    cs,
    bgTabId = "",
    nextUrl = "",
    { forcePlaceholderSync = false, unboundOnly = false } = {},
  ) {
    if (!cs?.browserTabs) return;
    const tid = String(bgTabId || "").trim();
    const normNext = nextUrl ? normalizeNavUrl(nextUrl) : "";
    for (const bt of cs.browserTabs.values()) {
      if (!bt) continue;
      const bView = bt.view;
      const slot = getDisplayedBrowserSlot(bView);
      const boundId = String(bt.boundBgTabId || "").trim();
      if (unboundOnly && boundId) continue;
      const effBgId = getEffectiveBgTabIdForView(bView);
      const matchesBgTab = unboundOnly
        ? !boundId && (slot === "background" || Boolean(bt.freezeFrame?.bgTabId))
        : tid
          ? boundId === tid || (!boundId && effBgId === tid)
          : !boundId;
      if (!matchesBgTab) continue;
      let cleared = false;
      if (bt.freezeFrame) {
        const ffSlot = String(bt.freezeFrame.displaySlot || "").trim();
        const isBgFrame = !ffSlot || ffSlot === "background";
        const ffBgId = String(bt.freezeFrame.bgTabId || "").trim();
        const bgMismatch = Boolean(unboundOnly && ffBgId && effBgId && ffBgId !== effBgId);
        const ffNormUrl = bt.freezeFrame.url ? normalizeNavUrl(bt.freezeFrame.url) : "";
        const urlMismatch = Boolean(!normNext || !ffNormUrl || ffNormUrl !== normNext);
        if (isBgFrame && (unboundOnly ? bgMismatch : urlMismatch)) {
          clearBrowserTabFreezeFrame(bt);
          cleared = true;
        }
      }
      if (chatId && bt.nativeHideReason === "overlay" && bt.tabId && (cleared || (forcePlaceholderSync && slot === "background"))) {
        syncNativePlaceholderState(chatId, bt.tabId, { mode: "overlay", url: nextUrl || getDisplayedBrowserUrl(bView) });
      }
    }
  }

  function syncNativePlaceholderState(cid, tabId, { mode = "syncing", url = "" } = {}) {
    const chatId = String(cid || "").trim();
    const tid = String(tabId || "").trim();
    if (!chatId || !tid) return;
    const cs = wb.chatStates.get(chatId);
    const bt = cs?.browserTabs?.get(tid) || null;
    const bView = bt?.view || cs?.browser || null;
    const targetUrl = String(url || getDisplayedBrowserUrl(bView) || "").trim();
    const displaySlot = getDisplayedBrowserSlot(bView);
    const bgTabId = displaySlot === "background" ? getEffectiveBgTabIdForView(bView) : "";

    const placeholder = queryBrowserPane(chatId, tid, "[data-wb-native-placeholder]");
    if (!placeholder) return;
    const img = placeholder.querySelector?.("[data-wb-freeze-img]") || null;
    const label = placeholder.querySelector?.("[data-wb-native-stage-label]") || null;

    if (mode === "overlay") {
      const ff = bt?.freezeFrame || null;
      if (isFreezeFrameMatch(bt, ff, displaySlot, bgTabId, targetUrl) && img) {
        if (img.getAttribute?.("src") !== ff.dataUrl) {
          if (typeof img.setAttribute === "function") img.setAttribute("src", ff.dataUrl);
          else img.src = ff.dataUrl;
        }
        img.classList?.remove?.("hidden");
        label?.classList?.add?.("hidden");
        label?.classList?.remove?.("shimmer-text");
        placeholder.classList?.add?.("has-freeze-frame");
      } else {
        if (img) {
          img.classList?.add?.("hidden");
          if (typeof img.removeAttribute === "function") img.removeAttribute("src");
        }
        placeholder.classList?.remove?.("has-freeze-frame");
        if (label) {
          label.classList?.remove?.("hidden");
          label.classList?.remove?.("shimmer-text");
          label.textContent = OVERLAY_PLACEHOLDER_TEXT;
        }
      }
      return;
    }

    if (img) {
      img.classList?.add?.("hidden");
      if (typeof img.removeAttribute === "function") img.removeAttribute("src");
    }
    placeholder.classList?.remove?.("has-freeze-frame");
    if (label) {
      label.classList?.remove?.("hidden");
      label.classList?.add?.("shimmer-text");
      label.textContent = `原生浏览器视口同步中 (${targetUrl})`;
    }
  }

  function closeSlotDropdowns(chatId = "", { exceptEl = null, syncBounds = false } = {}) {
    const cid = chatId || wb.activeChatId;
    const slotEl = getChatSlotEl(cid);
    if (!slotEl || typeof slotEl.querySelectorAll !== "function") return false;
    let closedBrowserOverlay = false;
    const menuSelectors = [
      "[data-wb-url-dropdown]:not(.hidden)",
      "[data-wb-browser-more-menu]:not(.hidden)",
      "[data-wb-softlock-menu]:not(.hidden)",
      "[data-wb-omni-menu]:not(.hidden)",
    ];
    for (const sel of menuSelectors) {
      const nodes = slotEl.querySelectorAll(sel) || [];
      nodes.forEach((m) => {
        if (exceptEl && m === exceptEl) return;
        m.classList?.add?.("hidden");
        if (m.classList?.contains?.("wb-browser-dropdown")) closedBrowserOverlay = true;
      });
    }
    if (!exceptEl || !exceptEl.hasAttribute?.("data-wb-browser-more-menu")) {
      (slotEl.querySelectorAll("[data-wb-browser-more-btn]") || []).forEach((btn) =>
        btn.setAttribute?.("aria-expanded", "false"),
      );
    }
    if (!exceptEl || !exceptEl.hasAttribute?.("data-wb-softlock-menu")) {
      (slotEl.querySelectorAll("[data-wb-softlock-btn]") || []).forEach((btn) =>
        btn.setAttribute?.("aria-expanded", "false"),
      );
    }
    if (closedBrowserOverlay && syncBounds) {
      syncNativeBrowserBounds({ force: true });
    }
    return closedBrowserOverlay;
  }

  let _nativeBoundsRaf = 0;
  let _nativeBoundsSyncSeq = 0;
  let _nativeBoundsCancelGen = 0;
  let _nativeBoundsPendingForce = false;
  let _nativeBoundsRetryTimer = 0;
  let _nativeBoundsRetryCount = 0;
  const _NATIVE_BOUNDS_MAX_RETRIES = 6;

  function cancelPendingNativeBoundsSync() {
    _nativeBoundsSyncSeq++;
    _nativeBoundsCancelGen++;
    _nativeBoundsPendingForce = false;
    _nativeBoundsRetryCount = 0;
    if (_nativeBoundsRaf) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(_nativeBoundsRaf);
      else clearTimeout(_nativeBoundsRaf);
      _nativeBoundsRaf = 0;
    }
    if (_nativeBoundsRetryTimer) {
      clearTimeout(_nativeBoundsRetryTimer);
      _nativeBoundsRetryTimer = 0;
    }
  }

  function shouldObserveOverlayMutations() {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined" || !document.body) return false;
    if (!isNativeBrowser() && wb.bgIframes.size === 0) return false;
    return isWorkbenchVisibleForActiveView();
  }

  function syncOverlayMutationObserver() {
    if (!wb.mutationObserver) return;
    const want = shouldObserveOverlayMutations();
    if (want && !wb._mutationObserverActive) {
      wb.mutationObserver.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ["class"],
        childList: true,
      });
      wb._mutationObserverActive = true;
    } else if (!want && wb._mutationObserverActive) {
      wb.mutationObserver.disconnect();
      wb._mutationObserverActive = false;
    }
  }

  function scheduleNativeBrowserBoundsSync({ force = false, defer = false } = {}) {
    syncOverlayMutationObserver();
    if (!isNativeBrowser()) {
      if (wb.bgIframes.size === 0) return;
      if (force && !defer) {
        cancelPendingNativeBoundsSync();
        syncWebBgIframeBounds();
        return;
      }
      if (_nativeBoundsRaf) return;
      const seq = ++_nativeBoundsSyncSeq;
      const run = () => {
        if (seq !== _nativeBoundsSyncSeq) return;
        _nativeBoundsRaf = 0;
        syncWebBgIframeBounds();
      };
      if (typeof requestAnimationFrame === "function") {
        _nativeBoundsRaf = requestAnimationFrame(run);
      } else {
        run();
      }
      return;
    }
    if (force && !defer) {
      cancelPendingNativeBoundsSync();
      syncNativeBrowserBounds({ force: true });
      return;
    }
    if (force) _nativeBoundsPendingForce = true;
    if (_nativeBoundsRaf) return;
    const seq = ++_nativeBoundsSyncSeq;
    const run = () => {
      if (seq !== _nativeBoundsSyncSeq) return;
      _nativeBoundsRaf = 0;
      const shouldForce = _nativeBoundsPendingForce;
      _nativeBoundsPendingForce = false;
      syncNativeBrowserBounds({ force: shouldForce });
    };
    if (typeof requestAnimationFrame === "function") {
      _nativeBoundsRaf = requestAnimationFrame(run);
    } else {
      run();
    }
  }

  function syncNativeBrowserBounds({ force = false } = {}) {
    syncOverlayMutationObserver();
    if (!isNativeBrowser()) {
      syncWebBgIframeBounds();
      return;
    }

    const activeView = B?.state?.activeView;
    const isCollab = activeView?.kind === "chat" && Boolean(activeView.id);
    const cid = isCollab ? activeView.id : wb.activeChatId || "default";
    const cs = isCollab ? wb.chatStates.get(activeView.id) : null;
    const activeTab = cs ? cs.tabs.find((t) => t.id === cs.activeTabId) : null;
    const activeTabId = activeTab?.kind === "browser" ? activeTab.id : "";
    const activeBt = cs && activeTabId ? ensureBrowserTabState(cs, activeTabId) : null;
    const activeBrowserView = activeBt ? activeBt.view : cs?.browser;
    const displayedUrl = getDisplayedBrowserUrl(activeBrowserView);
    const displaySlot = getDisplayedBrowserSlot(activeBrowserView);

    // Fast path: skip all 9 DOM queries (viewport + 8 overlay queries) when native browser is not active
    const browserTabReady =
      isCollab &&
      !B?.state?.splitView &&
      isChatWorkbenchOpen(cid) &&
      activeTab?.kind === "browser" &&
      Boolean(displayedUrl) &&
      !activeBrowserView?.serversDrawerOpen;

    if (!browserTabReady || document.visibilityState === "hidden") {
      _nativeBoundsRetryCount = 0;
      if (_nativeBoundsRetryTimer) {
        clearTimeout(_nativeBoundsRetryTimer);
        _nativeBoundsRetryTimer = 0;
      }
      if (activeBt) {
        clearBrowserTabFreezeFrame(activeBt, { resetReason: true });
      }
      const key = `hidden:${cid}`;
      wb.nativeVisibleBounds = null;
      if (force || wb.nativeLastBoundsKey !== key) {
        wb.nativeLastBoundsKey = key;
        const hideTabId = activeTabId || cs?.activeBrowserTabId || "";
        postNative(
          { action: "syncBounds", ...(hideTabId ? { tabId: hideTabId } : {}), x: 0, y: 0, width: 0, height: 0, visible: false },
          cid,
        );
      }
      return;
    }

    const viewport = queryBrowserPane(cid, activeTabId, "[data-wb-browser-viewport]");
    const viewportRect =
      viewport && typeof viewport.getBoundingClientRect === "function"
        ? viewport.getBoundingClientRect()
        : null;
    const hasViewportRect = Boolean(viewportRect && typeof viewportRect === "object");
    const isCollapsedRect =
      hasViewportRect && (Number(viewportRect.width) < 20 || Number(viewportRect.height) < 20);
    const blockedByOverlay =
      Boolean(viewport) &&
      (hasFullscreenBlockingOverlayOpen() || (!isCollapsedRect && hasBlockingOverlayOpen(cid, viewportRect)));

    if (blockedByOverlay) {
      _nativeBoundsRetryCount = 0;
      if (_nativeBoundsRetryTimer) {
        clearTimeout(_nativeBoundsRetryTimer);
        _nativeBoundsRetryTimer = 0;
      }
      const wasVisible = Boolean(wb.nativeVisibleBounds);
      wb.nativeVisibleBounds = null;
      const bgTabId = displaySlot === "background" ? String(activeBt?.boundBgTabId || "").trim() : "";
      const effectiveBgKey = displaySlot === "background" ? getEffectiveBgTabIdForView(activeBrowserView) : "";
      if (activeBt) {
        activeBt.nativeHideReason = "overlay";
      }
      syncNativePlaceholderState(cid, activeTabId, { mode: "overlay", url: displayedUrl });
      const key = `hidden-overlay:${cid}:${activeTabId}:${displaySlot}:${effectiveBgKey}`;
      if (force || wb.nativeLastBoundsKey !== key) {
        wb.nativeLastBoundsKey = key;
        postNative(
          {
            action: "syncBounds",
            tabId: activeTabId,
            ...(bgTabId ? { bgTabId } : {}),
            displaySlot,
            slot: displaySlot,
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            visible: false,
            hideReason: "overlay",
            captureFreezeFrame: wasVisible,
            url: displayedUrl,
          },
          cid,
        );
      }
      return;
    }

    if (!viewport) {
      _nativeBoundsRetryCount = 0;
      if (_nativeBoundsRetryTimer) {
        clearTimeout(_nativeBoundsRetryTimer);
        _nativeBoundsRetryTimer = 0;
      }
      if (activeBt) {
        clearBrowserTabFreezeFrame(activeBt, { resetReason: true });
      }
      const key = `hidden:${cid}`;
      wb.nativeVisibleBounds = null;
      if (force || wb.nativeLastBoundsKey !== key) {
        wb.nativeLastBoundsKey = key;
        postNative(
          { action: "syncBounds", tabId: activeTabId, x: 0, y: 0, width: 0, height: 0, visible: false },
          cid,
        );
      }
      return;
    }

    const r = viewportRect;
    if (!r || r.width < 20 || r.height < 20) {
      const key = `hidden:${cid}`;
      wb.nativeVisibleBounds = null;
      if (force || wb.nativeLastBoundsKey !== key) {
        wb.nativeLastBoundsKey = key;
        postNative(
          { action: "syncBounds", tabId: activeTabId, x: 0, y: 0, width: 0, height: 0, visible: false },
          cid,
        );
      }
      // Pane may have just unhidden or switched chats before layout settled; retry a few frames so WKWebView never gets stuck on placeholder
      if (_nativeBoundsRetryCount < _NATIVE_BOUNDS_MAX_RETRIES && !_nativeBoundsRetryTimer) {
        _nativeBoundsRetryCount++;
        const retryGen = _nativeBoundsCancelGen;
        const delayMs = _nativeBoundsRetryCount <= 2 ? 16 : 50;
        _nativeBoundsRetryTimer = setTimeout(() => {
          _nativeBoundsRetryTimer = 0;
          if (retryGen !== _nativeBoundsCancelGen) return;
          syncNativeBrowserBounds({ force: true });
        }, delayMs);
      }
      return;
    }

    _nativeBoundsRetryCount = 0;
    if (_nativeBoundsRetryTimer) {
      clearTimeout(_nativeBoundsRetryTimer);
      _nativeBoundsRetryTimer = 0;
    }

    if (activeBt && (activeBt.nativeHideReason || activeBt.freezeFrame)) {
      clearBrowserTabFreezeFrame(activeBt, { resetReason: true });
      syncNativePlaceholderState(cid, activeTabId, { mode: "syncing", url: displayedUrl });
    }

    // Only navigate native foreground slot when displaying foreground
    if (displaySlot === "foreground") {
      navigateNativeIfNeeded(cid, displayedUrl, { tabId: activeTabId });
    }

    const bgTabId = displaySlot === "background" ? String(activeBt?.boundBgTabId || "").trim() : "";
    const effectiveBgKey = displaySlot === "background" ? getEffectiveBgTabIdForView(activeBrowserView) : "";
    const devtoolsOpen = Boolean(activeBrowserView?.devtoolsOpen);
    const payload = {
      action: "syncBounds",
      tabId: activeTabId,
      ...(displaySlot === "background" ? { bgTabId } : {}),
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
      visible: true,
      devtoolsOpen,
      url: displayedUrl,
      displaySlot,
      slot: displaySlot,
    };
    const key = `${cid}:${activeTabId}:${bgTabId}:${effectiveBgKey}:${displaySlot}:${payload.x}:${payload.y}:${payload.width}:${payload.height}:${devtoolsOpen ? 1 : 0}:1`;
    wb.nativeVisibleBounds = {
      left: payload.x,
      top: payload.y,
      width: payload.width,
      height: payload.height,
      right: payload.x + payload.width,
      bottom: payload.y + payload.height,
    };
    if (force || wb.nativeLastBoundsKey !== key) {
      wb.nativeLastBoundsKey = key;
      postNative(payload, cid);
    }
  }

  function hideNativeBrowserImmediately(chatId = "", { force = false, reason = "" } = {}) {
    cancelPendingNativeBoundsSync();
    const wasVisible = Boolean(wb.nativeVisibleBounds);
    wb.nativeVisibleBounds = null;
    if (!isNativeBrowser()) {
      for (const entry of wb.bgIframes.values()) {
        hideWebBgIframeOffscreen(entry);
      }
      if (wb.bgHostEl) wb.bgHostEl.setAttribute("aria-hidden", "true");
      return;
    }
    const cid = chatId || wb.activeChatId || "default";
    const cs = wb.chatStates.get(cid);
    const hideTabId = getActiveBrowserTab(cs)?.id || cs?.activeBrowserTabId || "";
    const currentTab = cs?.tabs?.find((t) => t && t.id === cs.activeTabId) || null;
    const activeBt = cs && hideTabId ? cs.browserTabs?.get(hideTabId) || null : null;
    if (
      reason === "overlay" &&
      !B?.state?.splitView &&
      isChatWorkbenchOpen(cid) &&
      currentTab?.kind === "browser" &&
      currentTab.id === hideTabId &&
      activeBt
    ) {
      const activeBrowserView = activeBt.view;
      const displayedUrl = getDisplayedBrowserUrl(activeBrowserView);
      const displaySlot = getDisplayedBrowserSlot(activeBrowserView);
      const bgTabId = displaySlot === "background" ? String(activeBt.boundBgTabId || "").trim() : "";
      const effectiveBgKey = displaySlot === "background" ? getEffectiveBgTabIdForView(activeBrowserView) : "";
      if (displayedUrl && !activeBrowserView?.serversDrawerOpen) {
        activeBt.nativeHideReason = "overlay";
        syncNativePlaceholderState(cid, hideTabId, { mode: "overlay", url: displayedUrl });
        const key = `hidden-overlay:${cid}:${hideTabId}:${displaySlot}:${effectiveBgKey}`;
        if (force || wb.nativeLastBoundsKey !== key) {
          wb.nativeLastBoundsKey = key;
          postNative(
            {
              action: "syncBounds",
              tabId: hideTabId,
              ...(bgTabId ? { bgTabId } : {}),
              displaySlot,
              slot: displaySlot,
              x: 0,
              y: 0,
              width: 0,
              height: 0,
              visible: false,
              hideReason: "overlay",
              captureFreezeFrame: wasVisible,
              url: displayedUrl,
            },
            cid,
          );
        }
        return;
      }
    }
    if (activeBt) {
      clearBrowserTabFreezeFrame(activeBt, { resetReason: true });
    }
    const key = `hidden:${cid}`;
    if (force || wb.nativeLastBoundsKey !== key) {
      wb.nativeLastBoundsKey = key;
      postNative(
        { action: "syncBounds", ...(hideTabId ? { tabId: hideTabId } : {}), x: 0, y: 0, width: 0, height: 0, visible: false },
        cid,
      );
    }
  }

  function resetInspectModeForChat(chatId, tabId = "") {
    const cid = chatId || wb.activeChatId || "";
    const cs = cid ? wb.chatStates.get(cid) : null;
    const tid = String(tabId || "").trim();

    if (tid) {
      const bt = cs?.browserTabs?.get(tid) || null;
      const wasInspecting = Boolean(bt?.inspectMode);
      if (bt?.inspectMode) {
        bt.inspectMode = false;
      }
      if (isNativeBrowser()) {
        const navTarget = bt ? getNativeCommandSlotAndTab(bt, tid) : { slot: "foreground", tabId: tid, bgTabId: "" };
        postNative(
          {
            action: "setInspectMode",
            enabled: false,
            ...(navTarget.slot === "background" ? { slot: "background", bgTabId: navTarget.bgTabId } : {}),
            tabId: navTarget.tabId,
          },
          cid || "default",
        );
      } else if (cid) {
        const fgIframe = queryBrowserPane(cid, tid, "[data-wb-browser-iframe]");
        const bgIframe = getBgIframeEntry(cid, bt?.boundBgTabId || "")?.iframe || null;
        for (const iframe of [fgIframe, bgIframe]) {
          if (!iframe?.contentWindow) continue;
          const srcAttr = String(iframe.getAttribute?.("src") || iframe.src || "");
          let sameOriginAccessible = true;
          if (!wasInspecting) {
            try {
              void iframe.contentDocument;
            } catch {
              sameOriginAccessible = false;
            }
          }
          if (wasInspecting || (isProxiedBrowserSrc(srcAttr) && sameOriginAccessible)) {
            try {
              iframe.contentWindow.postMessage({ type: "workbench-inspect-mode", enabled: false }, window.location.origin);
            } catch {}
          }
        }
      }
      if (wasInspecting && cs) {
        updateBrowserToolbarInPlace(cs, cid, { tabId: tid, syncBounds: false });
      }
      return;
    }

    let wasInspecting = false;
    const resetTabIds = [];
    if (cs) {
      if (cs.browserTabs) {
        for (const [id, bt] of cs.browserTabs.entries()) {
          if (bt?.inspectMode) {
            wasInspecting = true;
            bt.inspectMode = false;
            resetTabIds.push(id);
          }
        }
      }
      if (cs.pendingBrowserTab?.inspectMode) {
        wasInspecting = true;
        cs.pendingBrowserTab.inspectMode = false;
      }
    }
    if (isNativeBrowser()) {
      postNative({ action: "setInspectMode", enabled: false }, cid || "default");
      return;
    }
    if (!cid) return;
    const fgIframes = [...queryChatSlotAll(cid, "[data-wb-browser-iframe]")];
    const bgIframesForChat = [];
    for (const entry of wb.bgIframes.values()) {
      if (entry?.chatId === cid && entry?.iframe) bgIframesForChat.push(entry.iframe);
    }
    for (const iframe of [...fgIframes, ...bgIframesForChat]) {
      if (!iframe?.contentWindow) continue;
      const srcAttr = String(iframe.getAttribute?.("src") || iframe.src || "");
      let sameOriginAccessible = true;
      if (!wasInspecting) {
        try {
          void iframe.contentDocument;
        } catch {
          sameOriginAccessible = false;
        }
      }
      if (wasInspecting || (isProxiedBrowserSrc(srcAttr) && sameOriginAccessible)) {
        try {
          iframe.contentWindow.postMessage({ type: "workbench-inspect-mode", enabled: false }, window.location.origin);
        } catch {}
      }
    }
    if (wasInspecting && cs) {
      for (const id of resetTabIds) {
        updateBrowserToolbarInPlace(cs, cid, { tabId: id, syncBounds: false });
      }
    }
  }

  function navigateNativeIfNeeded(chatId, url, { force = false, tabId = "" } = {}) {
    if (!isNativeBrowser() || !url) return;
    const cid = chatId || wb.activeChatId || "default";
    const cs = wb.chatStates.get(cid);
    const tid = String(tabId || "").trim() || getActiveBrowserTab(cs)?.id || "";
    const key = nativeUrlKey(cid, tid);
    if (force || wb.nativeCurrentUrlByChat.get(key) !== url) {
      wb.nativeCurrentUrlByChat.set(key, url);
      const bt = tid ? cs?.browserTabs?.get(tid) : null;
      if (bt?.freezeFrame && (force || !bt.freezeFrame.url || normalizeNavUrl(bt.freezeFrame.url) !== normalizeNavUrl(url))) {
        clearBrowserTabFreezeFrame(bt);
        if (bt.nativeHideReason === "overlay") {
          syncNativePlaceholderState(cid, tid, { mode: "overlay", url });
        }
      }
      postNative({ action: "navigate", url, ...(tid ? { tabId: tid } : {}) }, cid);
    }
  }

  async function handleElementPicked(chatId, element, screenshotBase64 = "", tabId = "") {
    if (!B || !element) return;
    const targetChatId = chatId || wb.activeChatId || (B.state.activeView?.kind === "chat" ? B.state.activeView.id : "");
    if (!targetChatId) return;

    const tag = String(element.tagName || "el").toLowerCase().replace(/[^a-z0-9_-]/g, "") || "el";
    let uploaded = null;
    if (screenshotBase64) {
      try {
        const res = await B.api("/api/attachments", {
          method: "POST",
          body: JSON.stringify({
            name: `element-${tag}-${Date.now()}.png`,
            mimeType: "image/png",
            dataBase64: screenshotBase64.startsWith("data:")
              ? screenshotBase64
              : `data:image/png;base64,${screenshotBase64}`,
          }),
        });
        uploaded = res.attachment || null;
      } catch (err) {
        B.showToast(`元素截图保存失败（已保留元素信息）: ${err.message}`, true);
      }
    }

    const cs = wb.chatStates.get(targetChatId);
    const bView = getBrowserTabView(cs, tabId);
    const pageUrl = element.pageUrl || getDisplayedBrowserUrl(bView) || "";
    const pageTitle = element.pageTitle || getDisplayedBrowserTitle(bView) || "";
    const selector = String(element.selector || element.domPath || tag).trim();
    const userNote = String(element.userNote || "").trim();

    const chip = {
      kind: "element",
      name: `<${tag}> ${selector.slice(0, 48)}`,
      pageUrl,
      pageTitle,
      selector,
      domPath: String(element.domPath || ""),
      tagName: tag,
      textSnippet: String(element.textSnippet || "").slice(0, 400),
      outerHTMLSnippet: String(element.outerHTMLSnippet || "").slice(0, 1200),
      rect: element.rect || null,
      computedStyles: element.computedStyles || null,
      userNote,
      path: uploaded?.path || "",
      url: uploaded?.url || "",
      screenshotPath: uploaded?.path || "",
      screenshotUrl: uploaded?.url || "",
      size: uploaded?.size || 0,
      mimeType: uploaded?.mimeType || (uploaded?.path ? "image/png" : ""),
    };

    const draftKey = `chat:${targetChatId}`;
    const cur = [...B.getDraftAttachments(draftKey), chip].slice(0, 20);
    B.setDraftAttachments(draftKey, cur);
    B.refreshChatComposerAttachments(targetChatId, { focus: true });
    B.showToast(`已将元素 <${tag}> 加入对话框${userNote ? `（${userNote.slice(0, 24)}）` : ""}，可继续点选或 @研发 发送`);
  }

  function resolveNativeForegroundTab(cs, evTabId = "") {
    if (!cs) return { tab: null, bt: null, stale: false };
    const tid = String(evTabId || "").trim();
    if (tid) {
      const tab = cs.tabs.find((t) => t && t.id === tid && t.kind === "browser") || null;
      const bt = cs.browserTabs?.get(tid) || null;
      if (tab && bt) return { tab, bt, stale: false };
      return { tab: null, bt: null, stale: true };
    }
    const activeTab = getActiveBrowserTab(cs);
    const bt = activeTab ? ensureBrowserTabState(cs, activeTab.id) : getActiveOrPendingBrowserTabState(cs);
    return { tab: activeTab, bt, stale: false };
  }

  function syncSharedBgMirror(cs) {
    if (!cs?.browserShared) return;
    const shared = cs.browserShared;
    const activeId = String(shared.activeBgTabId || "").trim();
    const activeRec = activeId && shared.bgTabs?.has(activeId) ? shared.bgTabs.get(activeId) : null;
    if (activeRec) {
      shared.bgUrl = activeRec.url || "";
      shared.bgTitle = activeRec.title || "";
      shared.bgLoading = Boolean(activeRec.loading);
      shared.bgCanGoBack = Boolean(activeRec.canGoBack);
      shared.bgCanGoForward = Boolean(activeRec.canGoForward);
      shared.bgError = activeRec.error || "";
      shared.bgUpdatedAt = activeRec.updatedAt || Date.now();
    } else if (shared.bgTabs && shared.bgTabs.size === 0) {
      shared.activeBgTabId = "";
      shared.bgTabFollowPaused = false;
      if (shared.unreadBgTabIds instanceof Set) shared.unreadBgTabIds.clear();
      shared.bgNotice = null;
      shared.dismissedBgNoticeKey = "";
      shared.bgUrl = "";
      shared.bgTitle = "";
      shared.bgLoading = false;
      shared.bgCanGoBack = false;
      shared.bgCanGoForward = false;
      shared.bgError = "";
    }
  }

  function clearBgTabUnread(cs, bgTabId) {
    const tid = String(bgTabId || "").trim();
    if (!cs?.browserShared || !tid) return false;
    const shared = cs.browserShared;
    let changed = false;
    if (shared.unreadBgTabIds instanceof Set && shared.unreadBgTabIds.delete(tid)) {
      changed = true;
    }
    if (shared.bgNotice && shared.bgNotice.bgTabId === tid) {
      shared.bgNotice = null;
      changed = true;
    }
    return changed;
  }

  function upsertLocalBgTab(cs, bgTabId, patch = {}, { makeActive = false, touch = true } = {}) {
    if (!cs?.browserShared) return null;
    const tid = String(bgTabId || "").trim();
    if (!tid) return null;
    const shared = cs.browserShared;
    if (!(shared.bgTabs instanceof Map)) shared.bgTabs = new Map();
    const now = Date.now();
    let rec = shared.bgTabs.get(tid);
    const prevRecUrl = rec?.url || "";
    const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
    if (!rec) {
      rec = {
        tabId: tid,
        url: "",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: "",
        busy: false,
        busyCount: 0,
        actionLabel: "",
        updatedAt: now,
        _mutSeq: wb.bgMutationSeq++,
      };
      shared.bgTabs.set(tid, rec);
    } else {
      rec._mutSeq = wb.bgMutationSeq++;
    }
    if (patch && typeof patch === "object") {
      if (typeof patch.url === "string" && patch.url) rec.url = patch.url;
      if (typeof patch.title === "string" && (patch.title || patch.allowEmptyTitle)) rec.title = patch.title;
      if (patch.loading !== undefined) rec.loading = Boolean(patch.loading);
      if (patch.canGoBack !== undefined) rec.canGoBack = Boolean(patch.canGoBack);
      if (patch.canGoForward !== undefined) rec.canGoForward = Boolean(patch.canGoForward);
      if (typeof patch.error === "string") rec.error = patch.error;
      if (patch.busy !== undefined) rec.busy = Boolean(patch.busy);
      if (patch.busyCount !== undefined) rec.busyCount = Math.max(0, Number(patch.busyCount) || 0);
      if (typeof patch.actionLabel === "string") rec.actionLabel = patch.actionLabel;
      if (Number.isFinite(Number(patch.updatedAt)) && Number(patch.updatedAt) > 0) {
        rec.updatedAt = Number(patch.updatedAt);
      } else if (touch) {
        rec.updatedAt = now;
      }
    } else if (touch) {
      rec.updatedAt = now;
    }

    if (makeActive || !shared.activeBgTabId || !shared.bgTabs.has(shared.activeBgTabId)) {
      shared.activeBgTabId = tid;
    }
    syncSharedBgMirror(cs);
    if (patch && typeof patch.url === "string" && patch.url && prevRecUrl && normalizeNavUrl(prevRecUrl) !== normalizeNavUrl(rec.url)) {
      clearBgFreezeFramesForTab("", cs, tid, rec.url);
    }
    if (prevActiveBgTabId && prevActiveBgTabId !== shared.activeBgTabId) {
      clearBgFreezeFramesForTab("", cs, prevActiveBgTabId, "", { unboundOnly: true });
    }
    return rec;
  }

  function findMappedWorkbenchTabForBgTab(cs, bgTabId) {
    const tid = String(bgTabId || "").trim();
    if (!cs || !tid) return null;
    for (const t of cs.tabs || []) {
      if (!t || t.kind !== "browser") continue;
      const bt = cs.browserTabs?.get(t.id);
      if (bt && bt.boundBgTabId === tid) return { tab: t, bt };
    }
    return null;
  }

  function removeBackgroundTabMapping(chatId, bgTabId, { fromServer = true } = {}) {
    const cid = String(chatId || "").trim();
    const tid = String(bgTabId || "").trim();
    if (!cid || !tid) return false;
    const cs = wb.chatStates.get(cid);
    if (!isNativeBrowser()) {
      destroyBgIframe(cid, tid);
    }
    if (!cs?.browserShared) return false;
    const shared = cs.browserShared;
    const existed = Boolean(shared.bgTabs?.delete(tid));
    clearBgTabUnread(cs, tid);
    if (shared.activeBgTabId === tid) {
      let nextActive = null;
      for (const rec of shared.bgTabs.values()) {
        if (!nextActive || (rec.updatedAt || 0) >= (nextActive.updatedAt || 0)) {
          nextActive = rec;
        }
      }
      shared.activeBgTabId = nextActive ? nextActive.tabId : "";
    }
    syncSharedBgMirror(cs);

    const mapped = findMappedWorkbenchTabForBgTab(cs, tid);
    if (mapped) {
      const { tab, bt } = mapped;
      if (bt.url) {
        bt.boundBgTabId = "";
        setBrowserViewingBackground(cid, false, tab.id);
        tab.url = bt.url;
        tab.title = normalizeStandardTabTitle("browser", bt.title || shortUrlTitle(bt.url));
        updateBrowserToolbarInPlace(cs, cid, { tabId: tab.id, syncBounds: false });
        updateBackgroundStatusIndicatorInPlace(cid, tab.id);
        refreshBrowserWatchUi(cid, tab.id);
        if (getChatSlot(cid)) renderTabBar(cid);
        if (isVisibleWorkbenchForChat(cid) && cs.activeTabId === tab.id && !bt.serversDrawerOpen) {
          if (isNativeBrowser()) {
            scheduleNativeBrowserBoundsSync({ force: true, defer: true });
          } else {
            syncWebBgIframeBounds(cid);
            if (!queryBrowserPane(cid, tab.id, "[data-wb-browser-iframe]")) {
              renderWorkbenchShell({ forceBody: true });
            }
          }
        }
      } else {
        closeTab(cid, tab.id, { fromServer });
      }
    } else if (existed && getChatSlot(cid)) {
      renderTabBar(cid);
    }
    refreshBackgroundNoticeUi(cid);
    return existed || Boolean(mapped);
  }

  function reconcileBackgroundWorkbenchTabs(
    chatId,
    { activeCommand = false, prevActiveBgTabId = "", allowAutoFollowSwitch = false, fromHydrate = false } = {},
  ) {
    const cid = String(chatId || "").trim();
    const cs = cid ? wb.chatStates.get(cid) : null;
    if (!cs) return;
    const shared = cs.browserShared;
    if (!(shared.bgTabs instanceof Map) || shared.bgTabs.size === 0) {
      applyBackgroundUpdateToBrowserTabs(cid, { activeCommand });
      refreshBackgroundNoticeUi(cid);
      return;
    }

    if (!(shared.unreadBgTabIds instanceof Set)) {
      shared.unreadBgTabIds = new Set();
    }

    const prevMappedUrlByBgId = new Map();
    for (const t of cs.tabs || []) {
      if (!t || t.kind !== "browser") continue;
      const bt = cs.browserTabs?.get(t.id);
      if (bt?.boundBgTabId) {
        prevMappedUrlByBgId.set(bt.boundBgTabId, String(t.url || "").trim());
      }
    }

    const curActiveTabBefore = cs.tabs.find((t) => t && t.id === cs.activeTabId) || null;
    const curActiveBtBefore =
      curActiveTabBefore?.kind === "browser" ? cs.browserTabs.get(curActiveTabBefore.id) || null : null;
    const curPaneElBefore = curActiveTabBefore?.kind === "browser" ? getBrowserTabPaneEl(cid, curActiveTabBefore.id) : null;
    const focusInsideCurPane = isNodeInsideElement(
      curPaneElBefore,
      typeof document !== "undefined" ? document.activeElement : null,
    );
    const userOnBlankBrowserTab = Boolean(
      curActiveTabBefore?.kind === "browser" && isBlankBrowserTab(cs, curActiveTabBefore),
    );
    if (userOnBlankBrowserTab && !focusInsideCurPane && shared.bgTabFollowPaused) {
      shared.bgTabFollowPaused = false;
    }

    const prevBgId = String(prevActiveBgTabId || "").trim();
    const nextBgId = String(shared.activeBgTabId || "").trim();
    const userWasFollowingPrevBgTab = Boolean(
      prevBgId &&
        nextBgId &&
        prevBgId !== nextBgId &&
        curActiveBtBefore &&
        curActiveBtBefore.boundBgTabId === prevBgId &&
        curActiveBtBefore.autoSyncBg !== false &&
        !curActiveBtBefore.bgFollowDetached &&
        isViewingBackground(curActiveBtBefore.view),
    );

    let tabsChanged = false;
    const newlyMappedBgIds = [];
    const urlChangedBgIds = [];
    for (const rec of shared.bgTabs.values()) {
      if (!rec || (!rec.url && !rec.busy && !rec.loading)) continue;
      let mapped = findMappedWorkbenchTabForBgTab(cs, rec.tabId);
      if (mapped) {
        const { tab, bt } = mapped;
        bt.remoteViewAutoPreferred = true;
        const prevUrl = prevMappedUrlByBgId.get(rec.tabId) || "";
        const canSyncBgIntoTab = bt.autoSyncBg !== false && !bt.bgFollowDetached;
        if (canSyncBgIntoTab || isViewingBackground(bt.view)) {
          const nextTitle = normalizeStandardTabTitle(
            "browser",
            rec.title || (rec.url ? shortUrlTitle(rec.url) : "浏览器"),
          );
          if (tab.title !== nextTitle) {
            tab.title = nextTitle;
            tabsChanged = true;
          }
          if (rec.url && tab.url !== rec.url) {
            tab.url = rec.url;
            if (isViewingBackground(bt.view)) {
              if (bt.freezeFrame && normalizeNavUrl(bt.freezeFrame.url || prevUrl) !== normalizeNavUrl(rec.url)) {
                clearBrowserTabFreezeFrame(bt);
              }
              if (bt.nativeHideReason === "overlay") {
                syncNativePlaceholderState(cid, tab.id, { mode: "overlay", url: rec.url });
              }
            }
            if (!fromHydrate && (activeCommand || allowAutoFollowSwitch || !prevUrl)) {
              urlChangedBgIds.push(rec.tabId);
            }
          }
        }
        if (canSyncBgIntoTab && rec.url) {
          setBrowserViewingBackground(cid, true, tab.id);
        }
      } else {
        // Reuse an unbound blank or default auto-sync browser tab for the first background page;
        // subsequent distinct background tabs append a new browser tab instead of overwriting earlier ones.
        const reusableTab = cs.tabs.find((t) => {
          if (!t || t.kind !== "browser") return false;
          const bt = cs.browserTabs.get(t.id);
          if (!bt || bt.boundBgTabId) return false;
          if (bt.autoSyncBg === false || bt.bgFollowDetached) return false;
          return isBlankBrowserTab(cs, t) || bt.autoSyncBg === true;
        });

        if (reusableTab) {
          const rBt = ensureBrowserTabState(cs, reusableTab.id);
          rBt.boundBgTabId = rec.tabId;
          rBt.remoteViewAutoPreferred = true;
          rBt.autoSyncBg = true;
          rBt.bgManualPause = false;
          rBt.bgFollowDetached = false;
          if (rec.url) {
            setBrowserViewingBackground(cid, true, reusableTab.id);
            reusableTab.url = rec.url;
          }
          const nextTitle = normalizeStandardTabTitle(
            "browser",
            rec.title || (rec.url ? shortUrlTitle(rec.url) : "浏览器"),
          );
          if (reusableTab.title !== nextTitle) reusableTab.title = nextTitle;
          if (rec.url && !fromHydrate) newlyMappedBgIds.push(rec.tabId);
          tabsChanged = true;
        } else {
          // Append a new mapped browser tab WITHOUT opening collapsed workbench or switching non-background tabs
          const newTab = {
            id: `tab-${wb.tabSeq++}`,
            kind: "browser",
            title: normalizeStandardTabTitle("browser", rec.title || (rec.url ? shortUrlTitle(rec.url) : "浏览器")),
            path: "",
            resourceId: "",
            url: rec.url || "",
          };
          ensureBrowserTabState(cs, newTab.id, {
            boundBgTabId: rec.tabId,
            remoteViewAutoPreferred: true,
            autoSyncBg: true,
            viewingBackground: Boolean(rec.url),
            bgFollowDetached: false,
            bgManualPause: false,
          });
          cs.tabs.push(newTab);
          if (rec.url && !fromHydrate) newlyMappedBgIds.push(rec.tabId);
          tabsChanged = true;
        }
      }
    }

    // Smoothly follow newly active background tab when ALL strict non-intrusion conditions hold:
    // (a) explicit allowAutoFollowSwitch (real bg tab activation/popup, never passive navState/telemetry),
    // (b) user has not paused tab auto-follow (!shared.bgTabFollowPaused),
    // (c) user was following prevBgId's mapped tab OR parked on a blank browser tab,
    // (d) focus is not currently inside the active browser pane.
    let switchedActiveTab = false;
    const canFollowFromBlankTab = Boolean(
      allowAutoFollowSwitch === true &&
        !shared.bgTabFollowPaused &&
        userOnBlankBrowserTab &&
        !focusInsideCurPane &&
        nextBgId &&
        shared.bgTabs.get(nextBgId)?.url,
    );
    if (allowAutoFollowSwitch === true && !shared.bgTabFollowPaused && (userWasFollowingPrevBgTab || canFollowFromBlankTab)) {
      const targetMapped = findMappedWorkbenchTabForBgTab(cs, nextBgId);
      if (targetMapped && cs.activeTabId !== targetMapped.tab.id && !focusInsideCurPane) {
        onLeavingActiveTab(cid, cs, cs.activeTabId, targetMapped.tab.id);
        cs.activeTabId = targetMapped.tab.id;
        cs.activeBrowserTabId = targetMapped.tab.id;
        switchedActiveTab = true;
      }
    }

    const wbVisible = isVisibleWorkbenchForChat(cid);
    let scrollTabId = "";
    if (switchedActiveTab && nextBgId) {
      clearBgTabUnread(cs, nextBgId);
    }

    if (!fromHydrate) {
      const noteworthyBgIds = new Set([...newlyMappedBgIds, ...urlChangedBgIds]);
      if (allowAutoFollowSwitch === true && nextBgId && prevBgId !== nextBgId && shared.bgTabs.get(nextBgId)?.url) {
        noteworthyBgIds.add(nextBgId);
      }

      let latestNoticeBgId = "";
      for (const bgId of noteworthyBgIds) {
        const mapped = findMappedWorkbenchTabForBgTab(cs, bgId);
        if (!mapped) continue;
        const isViewingThis =
          wbVisible &&
          cs.activeTabId === mapped.tab.id &&
          isViewingBackground(mapped.bt.view) &&
          !mapped.bt.serversDrawerOpen;
        if (isViewingThis) {
          clearBgTabUnread(cs, bgId);
        } else if (wbVisible) {
          shared.unreadBgTabIds.add(bgId);
          tabsChanged = true;
          latestNoticeBgId = bgId;
          scrollTabId = mapped.tab.id;
        }
      }

      if (latestNoticeBgId) {
        const noticeBgId = noteworthyBgIds.has(nextBgId) && shared.unreadBgTabIds.has(nextBgId) ? nextBgId : latestNoticeBgId;
        const rec = shared.bgTabs.get(noticeBgId);
        const mapped = findMappedWorkbenchTabForBgTab(cs, noticeBgId);
        const noticeUrl = rec?.url || mapped?.tab?.url || "";
        const noticeKey = `${noticeBgId}|${noticeUrl}`;
        if (rec && mapped && shared.dismissedBgNoticeKey !== noticeKey) {
          shared.bgNotice = {
            bgTabId: noticeBgId,
            tabId: mapped.tab.id,
            url: noticeUrl,
            title: rec.title || "",
            updatedAt: Date.now(),
          };
          shared.dismissedBgNoticeKey = "";
          if (!scrollTabId) scrollTabId = mapped.tab.id;
        }
      } else if (shared.bgNotice && shared.bgTabs.has(shared.bgNotice.bgTabId)) {
        // Keep an already-visible notice title/url fresh when end event arrives with real page title
        const curNoticeRec = shared.bgTabs.get(shared.bgNotice.bgTabId);
        if (curNoticeRec) {
          if (curNoticeRec.url) shared.bgNotice.url = curNoticeRec.url;
          if (curNoticeRec.title) shared.bgNotice.title = curNoticeRec.title;
        }
      }
    }

    if (switchedActiveTab && wbVisible) {
      renderWorkbenchShell({ forceBody: false });
      syncLiveBackgroundViewIfVisible(cid, cs.activeTabId);
      refreshBackgroundNoticeUi(cid);
    } else {
      if ((tabsChanged || activeCommand) && getChatSlot(cid)) {
        renderTabBar(cid, { scrollTabId: wbVisible ? scrollTabId : "" });
      }
      for (const bt of cs.browserTabs.values()) {
        if (!bt) continue;
        if (bt.boundBgTabId) {
          if (bt.autoSyncBg !== false && !bt.bgFollowDetached && isViewingBackground(bt.view)) {
            syncLiveBackgroundViewIfVisible(cid, bt.tabId);
          } else {
            updateBackgroundStatusIndicatorInPlace(cid, bt.tabId);
            if (isViewingBackground(bt.view)) {
              updateBrowserToolbarInPlace(cs, cid, { tabId: bt.tabId, syncBounds: false });
            }
          }
        } else {
          updateBackgroundStatusIndicatorInPlace(cid, bt.tabId);
        }
      }
      refreshBackgroundNoticeUi(cid);
    }
  }

  function applyServerBackgroundTabsSnapshot(
    chatId,
    {
      backgroundTabs = null,
      activeBackgroundTabId = "",
      evictedTabIds = null,
      closedTabId = "",
      activeCommand = false,
      prevActiveBgTabId = null,
      allowAutoFollowSwitch = false,
      fromHydrate = false,
    } = {},
  ) {
    const cid = String(chatId || "").trim();
    if (!cid) return;
    const cs = wb.chatStates.get(cid) || (Array.isArray(backgroundTabs) && backgroundTabs.length > 0 ? getOrCreateChatState(cid) : null);
    if (!cs) return;
    const shared = cs.browserShared;
    if (!(shared.bgTabs instanceof Map)) shared.bgTabs = new Map();
    const resolvedPrevActiveBgTabId =
      prevActiveBgTabId !== null && prevActiveBgTabId !== undefined
        ? String(prevActiveBgTabId || "").trim()
        : String(shared.activeBgTabId || "").trim();

    const toRemove = new Set();
    if (Array.isArray(evictedTabIds)) {
      for (const id of evictedTabIds) {
        const clean = String(id || "").trim();
        if (clean) toRemove.add(clean);
      }
    }
    const cleanClosed = String(closedTabId || "").trim();
    if (cleanClosed) toRemove.add(cleanClosed);
    for (const deadId of toRemove) {
      removeBackgroundTabMapping(cid, deadId, { fromServer: true });
    }

    if (Array.isArray(backgroundTabs)) {
      for (const item of backgroundTabs) {
        if (!item || !item.tabId) continue;
        upsertLocalBgTab(
          cs,
          item.tabId,
          {
            ...(typeof item.url === "string" && item.url ? { url: item.url } : {}),
            ...(typeof item.title === "string" ? { title: item.title } : {}),
            ...(item.loading !== undefined ? { loading: Boolean(item.loading) } : {}),
            ...(item.updatedAt ? { updatedAt: Number(item.updatedAt) } : {}),
          },
          { makeActive: Boolean(item.active), touch: false },
        );
      }
    }

    const cleanActive = String(activeBackgroundTabId || "").trim();
    if (cleanActive && shared.bgTabs.has(cleanActive)) {
      shared.activeBgTabId = cleanActive;
    } else if (!cleanActive && Array.isArray(backgroundTabs) && backgroundTabs.length === 0) {
      shared.activeBgTabId = "";
    }
    syncSharedBgMirror(cs);
    reconcileBackgroundWorkbenchTabs(cid, {
      activeCommand,
      prevActiveBgTabId: resolvedPrevActiveBgTabId,
      allowAutoFollowSwitch: Boolean(allowAutoFollowSwitch),
      fromHydrate: Boolean(fromHydrate),
    });
  }

  const CLOSED_FG_TAB_TOMBSTONE_TTL_MS = 15000;

  function pruneExpiredClosedFgTabs(closedMap, now = Date.now()) {
    if (!(closedMap instanceof Map)) return;
    for (const [tid, closedAt] of closedMap.entries()) {
      if (!Number.isFinite(closedAt) || now - closedAt > CLOSED_FG_TAB_TOMBSTONE_TTL_MS) {
        closedMap.delete(tid);
      }
    }
  }

  function markForegroundTabClosed(cs, tabId) {
    const tid = String(tabId || "").trim();
    if (!cs?.browserShared || !tid) return;
    if (!(cs.browserShared.closedFgTabIds instanceof Map)) {
      cs.browserShared.closedFgTabIds = new Map();
    }
    const now = Date.now();
    pruneExpiredClosedFgTabs(cs.browserShared.closedFgTabIds, now);
    cs.browserShared.closedFgTabIds.set(tid, now);
  }

  function clearForegroundTabClosed(cs, tabId) {
    const tid = String(tabId || "").trim();
    if (!cs?.browserShared || !tid) return;
    if (cs.browserShared.closedFgTabIds instanceof Map) {
      cs.browserShared.closedFgTabIds.delete(tid);
    }
  }

  function isForegroundTabRecentlyClosed(cs, tabId) {
    const tid = String(tabId || "").trim();
    if (!cs?.browserShared || !tid) return false;
    const closedMap = cs.browserShared.closedFgTabIds;
    if (!(closedMap instanceof Map) || !closedMap.has(tid)) return false;
    const closedAt = Number(closedMap.get(tid) || 0);
    if (!Number.isFinite(closedAt) || Date.now() - closedAt > CLOSED_FG_TAB_TOMBSTONE_TTL_MS) {
      closedMap.delete(tid);
      return false;
    }
    return true;
  }

  function removeForegroundTabFromServer(chatId, tabId) {
    const cid = String(chatId || "").trim();
    const tid = String(tabId || "").trim();
    if (!cid || !tid) return false;
    const cs = wb.chatStates.get(cid);
    if (!cs) return false;
    const existingTab = cs.tabs.find((t) => t && t.id === tid) || null;
    if (existingTab && existingTab.kind !== "browser") return false;
    const bt = existingTab ? cs.browserTabs?.get(tid) || null : null;
    if (bt?.boundBgTabId) return false;
    markForegroundTabClosed(cs, tid);
    if (!existingTab) {
      wb.nativeCurrentUrlByChat.delete(nativeUrlKey(cid, tid));
      return false;
    }
    closeTab(cid, tid, { fromServer: true });
    return true;
  }

  function applyServerForegroundTabsSnapshot(
    chatId,
    {
      foregroundTabs = null,
      activeForegroundTabId = "",
      foregroundNavState = null,
      evictedForegroundTabIds = null,
      closedTabId = "",
      fromHydrate = false,
      alignActiveTab = fromHydrate,
    } = {},
  ) {
    const cid = String(chatId || "").trim();
    if (!cid) return false;

    const toRemove = new Set();
    if (Array.isArray(evictedForegroundTabIds)) {
      for (const id of evictedForegroundTabIds) {
        const clean = String(id || "").trim();
        if (clean) toRemove.add(clean);
      }
    }
    const cleanClosedFgId = String(closedTabId || "").trim();
    if (cleanClosedFgId) toRemove.add(cleanClosedFgId);

    let removedAny = false;
    if (toRemove.size > 0) {
      for (const deadId of toRemove) {
        if (removeForegroundTabFromServer(cid, deadId)) {
          removedAny = true;
        }
      }
    }

    const cleanActiveFgId = String(activeForegroundTabId || "").trim();
    const rawList = Array.isArray(foregroundTabs) ? foregroundTabs : [];
    const candidates = [];

    if (rawList.length > 0) {
      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const tid = String(item.tabId || "").trim();
        if (!tid) continue;
        const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
        const normUrl = rawUrl ? normalizeNavUrl(rawUrl) : "";
        const loading = Boolean(item.loading);
        if (!normUrl && !loading) continue;
        candidates.push({
          tabId: tid,
          url: normUrl,
          title: typeof item.title === "string" ? item.title.trim() : "",
          loading: item.loading !== undefined ? loading : undefined,
          active: Boolean(item.active),
          updatedAt: Number(item.updatedAt || 0) || 0,
        });
      }
    } else if (cleanActiveFgId && foregroundNavState && typeof foregroundNavState === "object") {
      const rawUrl = typeof foregroundNavState.url === "string" ? foregroundNavState.url.trim() : "";
      const normUrl = rawUrl ? normalizeNavUrl(rawUrl) : "";
      const loading = Boolean(foregroundNavState.loading);
      if (normUrl || loading) {
        candidates.push({
          tabId: cleanActiveFgId,
          url: normUrl,
          title: typeof foregroundNavState.title === "string" ? foregroundNavState.title.trim() : "",
          loading: foregroundNavState.loading !== undefined ? loading : undefined,
          active: true,
          updatedAt: Number(foregroundNavState.updatedAt || 0) || 0,
        });
      }
    }

    if (!candidates.length) return removedAny;

    const dedupMap = new Map();
    for (const item of candidates) {
      dedupMap.set(item.tabId, item);
    }
    const validItems = [...dedupMap.values()];

    if (!wb.chatStates.has(cid)) {
      if (B && Array.isArray(B.state?.chats) && B.state.chats.length > 0 && !getChatById(cid)) {
        return false;
      }
    }
    const cs = wb.chatStates.get(cid) || getOrCreateChatState(cid);
    if (!cs) return false;

    const activeTabBefore = cs.tabs.find((t) => t && t.id === cs.activeTabId) || null;
    const hadValidActiveContentTabBefore = Boolean(
      activeTabBefore &&
        activeTabBefore.kind !== "launcher" &&
        !(activeTabBefore.kind === "browser" && isBlankBrowserTab(cs, activeTabBefore)),
    );
    const activeBrowserBefore = getActiveBrowserTab(cs);
    const hadValidActiveBrowserBefore = Boolean(
      activeBrowserBefore && !isBlankBrowserTab(cs, activeBrowserBefore),
    );
    const activeTabWasLoneLauncher = Boolean(
      cs.tabs.length === 1 && cs.tabs[0]?.kind === "launcher" && (!cs.activeTabId || cs.activeTabId === cs.tabs[0].id),
    );
    const wbVisible = isVisibleWorkbenchForChat(cid);
    const slotBefore = getChatSlot(cid);
    const focusInsideNonBrowserStage = isNodeInsideElement(
      slotBefore?.nonBrowserStageEl,
      typeof document !== "undefined" ? document.activeElement : null,
    );
    const allowReplaceLoneLauncher = Boolean(
      activeTabWasLoneLauncher && !focusInsideNonBrowserStage && (fromHydrate || !wbVisible),
    );

    let tabsChanged = false;
    const createdTabs = [];
    const updatedTabIds = [];
    const newlyPopulatedTabIds = new Set();

    for (const item of validItems) {
      const existingTab = cs.tabs.find((t) => t && t.id === item.tabId) || null;
      if (!existingTab) {
        if (isForegroundTabRecentlyClosed(cs, item.tabId)) continue;
        const created = createForegroundBrowserTab(cs, {
          tabId: item.tabId,
          url: item.url,
          title: item.title,
          replaceLoneLauncher: allowReplaceLoneLauncher,
        });
        created.bt.remoteViewAutoPreferred = true;
        if (item.loading !== undefined) {
          created.bt.loading = Boolean(item.loading);
        }
        if (created.bt.url) {
          wb.nativeCurrentUrlByChat.set(nativeUrlKey(cid, created.tab.id), created.bt.url);
        }
        tabsChanged = true;
        createdTabs.push(created.tab);
        continue;
      }

      if (existingTab.kind !== "browser") continue;
      const bt = ensureBrowserTabState(cs, existingTab.id);
      if (!bt || bt.boundBgTabId) continue;
      bt.remoteViewAutoPreferred = true;

      const paneUrlInput = queryBrowserPane(cid, existingTab.id, "[data-wb-browser-url]");
      const isUrlInputFocused = Boolean(
        paneUrlInput && typeof document !== "undefined" && document.activeElement === paneUrlInput,
      );

      let tabMutated = false;
      const prevNormUrl = normalizeNavUrl(bt.url || existingTab.url || "");
      if (item.url) {
        if (!isUrlInputFocused && (!prevNormUrl || prevNormUrl !== item.url)) {
          if (!prevNormUrl) newlyPopulatedTabIds.add(existingTab.id);
          bt.url = item.url;
          existingTab.url = item.url;
          wb.nativeCurrentUrlByChat.set(nativeUrlKey(cid, existingTab.id), item.url);
          if (bt.freezeFrame) {
            clearBrowserTabFreezeFrame(bt);
            if (bt.nativeHideReason === "overlay") {
              syncNativePlaceholderState(cid, existingTab.id, { mode: "overlay", url: item.url });
            }
          }
          tabMutated = true;
        } else if (prevNormUrl === item.url && !wb.nativeCurrentUrlByChat.has(nativeUrlKey(cid, existingTab.id))) {
          wb.nativeCurrentUrlByChat.set(nativeUrlKey(cid, existingTab.id), bt.url || item.url);
        }
      }

      if (item.title) {
        if (bt.title !== item.title) {
          bt.title = item.title;
          tabMutated = true;
        }
        const nextTabTitle = normalizeStandardTabTitle("browser", item.title);
        if (existingTab.title !== nextTabTitle) {
          existingTab.title = nextTabTitle;
          tabsChanged = true;
          tabMutated = true;
        }
      } else if (item.url && !bt.title) {
        const fallbackTitle = normalizeStandardTabTitle("browser", shortUrlTitle(item.url));
        if (existingTab.title !== fallbackTitle) {
          existingTab.title = fallbackTitle;
          tabsChanged = true;
          tabMutated = true;
        }
      }

      if (item.loading !== undefined && Boolean(bt.loading) !== Boolean(item.loading)) {
        bt.loading = Boolean(item.loading);
        tabMutated = true;
      }

      if (tabMutated) {
        updatedTabIds.push(existingTab.id);
      }
    }

    const findFgTabById = (id) => {
      if (!id) return null;
      const t = cs.tabs.find((x) => x && x.id === id && x.kind === "browser") || null;
      if (!t) return null;
      const bt = cs.browserTabs?.get(t.id);
      if (bt?.boundBgTabId) return null;
      return t;
    };

    let preferredFgTab = findFgTabById(cleanActiveFgId);
    if (!preferredFgTab) {
      const activeItem = validItems.find((it) => it.active);
      if (activeItem) preferredFgTab = findFgTabById(activeItem.tabId);
    }

    const curActiveStillExists = Boolean(cs.activeTabId && cs.tabs.some((t) => t && t.id === cs.activeTabId));
    let activeTabAligned = false;

    if (alignActiveTab && !hadValidActiveContentTabBefore) {
      const targetAlignTab =
        preferredFgTab || (!curActiveStillExists ? createdTabs[0] || cs.tabs[0] || null : null);
      if (targetAlignTab) {
        const curActivePaneEl =
          curActiveStillExists && activeTabBefore?.kind === "browser"
            ? getBrowserTabPaneEl(cid, activeTabBefore.id)
            : null;
        const focusInsideCurBlankBrowser = isNodeInsideElement(
          curActivePaneEl,
          typeof document !== "undefined" ? document.activeElement : null,
        );
        if (!focusInsideCurBlankBrowser || !curActiveStillExists) {
          if (curActiveStillExists && cs.activeTabId && cs.activeTabId !== targetAlignTab.id) {
            onLeavingActiveTab(cid, cs, cs.activeTabId, targetAlignTab.id);
          }
          if (cs.activeTabId !== targetAlignTab.id) {
            cs.activeTabId = targetAlignTab.id;
            activeTabAligned = true;
          }
          if (targetAlignTab.kind === "browser") {
            cs.activeBrowserTabId = targetAlignTab.id;
          }
        } else if (preferredFgTab && !hadValidActiveBrowserBefore) {
          cs.activeBrowserTabId = preferredFgTab.id;
        }
      }
    } else if (!curActiveStillExists) {
      const fallbackActive = preferredFgTab || createdTabs[0] || cs.tabs[0] || null;
      if (fallbackActive) {
        cs.activeTabId = fallbackActive.id;
        if (fallbackActive.kind === "browser") {
          cs.activeBrowserTabId = fallbackActive.id;
        }
        activeTabAligned = true;
      }
    } else if (preferredFgTab && (!cs.activeBrowserTabId || (alignActiveTab && !hadValidActiveBrowserBefore))) {
      cs.activeBrowserTabId = preferredFgTab.id;
    }

    if (!tabsChanged && !updatedTabIds.length && !activeTabAligned) {
      return removedAny;
    }

    if (getChatSlot(cid) && (tabsChanged || activeTabAligned)) {
      renderTabBar(cid);
    }

    if (wbVisible) {
      if (activeTabAligned) {
        renderWorkbenchShell({ forceBody: false });
      } else {
        for (const tid of updatedTabIds) {
          updateBrowserToolbarInPlace(cs, cid, { tabId: tid, syncBounds: false });
        }
        const curActiveTab = cs.tabs.find((t) => t && t.id === cs.activeTabId) || null;
        if (
          curActiveTab?.kind === "browser" &&
          newlyPopulatedTabIds.has(curActiveTab.id) &&
          isBrowserTabPaneEmptyStage(cid, curActiveTab.id)
        ) {
          const paneEl = getBrowserTabPaneEl(cid, curActiveTab.id);
          const focusInsidePane = isNodeInsideElement(
            paneEl,
            typeof document !== "undefined" ? document.activeElement : null,
          );
          if (!focusInsidePane) {
            renderWorkbenchShell({ forceBody: true });
          }
        }
      }
    }

    return true;
  }

  function applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand = false } = {}) {
    const cs = wb.chatStates.get(chatId);
    if (!cs) return;
    const shared = cs.browserShared;
    const targets =
      cs.browserTabs && cs.browserTabs.size > 0
        ? [...cs.browserTabs.values()]
        : [getActiveOrPendingBrowserTabState(cs)];

    for (const bt of targets) {
      if (!bt) continue;
      const canAutoSync = activeCommand
        ? Boolean(bt.autoSyncBg === true && shared.bgUrl)
        : Boolean(bt.autoSyncBg === true && !bt.bgFollowDetached && (bt.viewingBackground || shared.bgBusy) && shared.bgUrl);

      if (canAutoSync) {
        if (activeCommand) bt.bgFollowDetached = false;
        setBrowserViewingBackground(chatId, true, bt.tabId);
        syncLiveBackgroundViewIfVisible(chatId, bt.tabId);
      } else {
        updateBackgroundStatusIndicatorInPlace(chatId, bt.tabId);
        if (isViewingBackground(bt.view)) {
          updateBrowserToolbarInPlace(cs, chatId, { tabId: bt.tabId, syncBounds: false });
        }
      }
    }
  }

  function handleNativeBrowserEvent(ev) {
    if (!ev || typeof ev !== "object") return;

    if (ev.type === "commandResult") {
      const pending = wb.pendingNativeCommands.get(ev.cmdId);
      if (pending) {
        clearTimeout(pending.timer);
        wb.pendingNativeCommands.delete(ev.cmdId);
        if (ev.ok === false) pending.reject(new Error(ev.error || "Native browser command failed"));
        else pending.resolve(ev.result ?? null);
      }
      return;
    }

    if (ev.type === "snapshot") {
      const req = wb.pendingSnapshots.get(ev.requestId);
      if (req) {
        clearTimeout(req.timer);
        wb.pendingSnapshots.delete(ev.requestId);
        if (ev.error) req.reject(new Error(ev.error));
        else req.resolve(ev);
      }
      return;
    }

    if (ev.type === "freezeFrame") {
      if (typeof ev.dataUrl !== "string" || !ev.dataUrl.startsWith("data:image/")) return;
      const ffChatId = ev.chatId && ev.chatId !== "default" ? ev.chatId : wb.activeChatId;
      const liveCs = ffChatId ? wb.chatStates.get(ffChatId) : null;
      if (!liveCs) return;
      const ffEvTabId = String(ev.tabId || "").trim();
      const ffEvBgTabId = String(ev.bgTabId || "").trim();
      const ffEvSlot = String(ev.displaySlot || "").trim();
      let resolvedTabId = "";
      let targetBt = null;
      if (ffEvTabId) {
        const found = resolveNativeForegroundTab(liveCs, ffEvTabId);
        if (!found.stale && found.bt) {
          targetBt = found.bt;
          resolvedTabId = found.bt.tabId || ffEvTabId;
        }
      }
      const canLookupByBg =
        !targetBt &&
        ffEvSlot === "background" &&
        (!ffEvTabId || /^bg-/i.test(ffEvTabId) || (ffEvBgTabId && ffEvTabId === ffEvBgTabId));
      if (canLookupByBg) {
        const bgLookupId = ffEvBgTabId || ffEvTabId;
        const mappedBg = bgLookupId ? findMappedWorkbenchTabForBgTab(liveCs, bgLookupId) : null;
        if (mappedBg?.tab?.id && mappedBg.bt) {
          targetBt = mappedBg.bt;
          resolvedTabId = mappedBg.tab.id;
        } else {
          const activeTab = getActiveBrowserTab(liveCs);
          if (activeTab?.id) {
            targetBt = liveCs.browserTabs?.get(activeTab.id) || null;
            resolvedTabId = activeTab.id;
          }
        }
      } else if (!targetBt && !ffEvTabId) {
        const activeTab = getActiveBrowserTab(liveCs);
        if (activeTab?.id) {
          targetBt = liveCs.browserTabs?.get(activeTab.id) || null;
          resolvedTabId = activeTab.id;
        }
      }
      if (!targetBt || !resolvedTabId) return;
      if (targetBt.nativeHideReason !== "overlay" || wb.nativeVisibleBounds) return;
      const curDisplaySlot = getDisplayedBrowserSlot(targetBt.view);
      const curBgTabId = curDisplaySlot === "background" ? getEffectiveBgTabIdForView(targetBt.view) : "";
      const curUrl = getDisplayedBrowserUrl(targetBt.view);
      const resolvedFrameBgTabId =
        ffEvBgTabId ||
        (ffEvSlot === "background" && /^bg-/i.test(ffEvTabId) ? ffEvTabId : "") ||
        curBgTabId;
      const nextFrame = {
        dataUrl: ev.dataUrl,
        url: String(ev.url || "").trim() || curUrl,
        displaySlot: ffEvSlot || curDisplaySlot,
        bgTabId: resolvedFrameBgTabId,
        capturedAt: Date.now(),
      };
      if (!isFreezeFrameMatch(targetBt, nextFrame, curDisplaySlot, curBgTabId, curUrl)) return;
      targetBt.freezeFrame = nextFrame;
      syncNativePlaceholderState(ffChatId, resolvedTabId, { mode: "overlay", url: curUrl });
      return;
    }

    const chatId = ev.chatId && ev.chatId !== "default" ? ev.chatId : wb.activeChatId;
    const cs = chatId ? getOrCreateChatState(chatId) : null;
    const evTabId = String(ev.tabId || "").trim();
    const evBgTabId = String(ev.bgTabId || "").trim();

    if (ev.type === "backgroundTabClosed") {
      if (!chatId) return;
      const closedBgId = String(ev.closedTabId || evBgTabId || evTabId || "").trim();
      const nextActiveBgId = String(ev.activeTabId || ev.activeBackgroundTabId || "").trim();
      if (closedBgId) {
        removeBackgroundTabMapping(chatId, closedBgId, { fromServer: true });
      }
      const liveCs = wb.chatStates.get(chatId);
      if (liveCs?.browserShared) {
        const shared = liveCs.browserShared;
        const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
        if (nextActiveBgId && shared.bgTabs?.has(nextActiveBgId)) {
          shared.activeBgTabId = nextActiveBgId;
          syncSharedBgMirror(liveCs);
          reconcileBackgroundWorkbenchTabs(chatId, {
            activeCommand: false,
            prevActiveBgTabId,
            allowAutoFollowSwitch: false,
          });
        } else if (!nextActiveBgId && (!shared.bgTabs || shared.bgTabs.size === 0)) {
          shared.activeBgTabId = "";
          syncSharedBgMirror(liveCs);
        }
      }
      return;
    }

    if (ev.type === "telemetry") {
      const src = ev.source === "background" ? "background" : "foreground";
      if (chatId && Array.isArray(ev.events) && ev.events.length) {
        ingestLocalTelemetry(chatId, ev.events, {
          source: src,
          tabId: evTabId,
          skipServerPost: ev.deliveredToServer === true,
        });
      }
      return;
    }

    if (ev.type === "navState") {
      if (!cs) return;
      const shared = cs.browserShared;
      const src = ev.source === "background" ? "background" : "foreground";
      const deliveredToServer = ev.deliveredToServer === true;
      if (src === "background") {
        if (evTabId) {
          const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
          const prevBgTabUrl = String(shared.bgTabs?.get?.(evTabId)?.url || "").trim();
          const explicitMakeActive = ev.makeActive === true;
          const rec = upsertLocalBgTab(
            cs,
            evTabId,
            {
              ...(typeof ev.url === "string" && ev.url ? { url: ev.url } : {}),
              ...(typeof ev.title === "string" ? { title: ev.title, allowEmptyTitle: true } : {}),
              loading: Boolean(ev.loading),
              ...(ev.canGoBack !== undefined ? { canGoBack: Boolean(ev.canGoBack) } : {}),
              ...(ev.canGoForward !== undefined ? { canGoForward: Boolean(ev.canGoForward) } : {}),
              ...(typeof ev.error === "string" ? { error: ev.error } : {}),
            },
            { makeActive: Boolean(explicitMakeActive || !shared.activeBgTabId) },
          );
          if (typeof ev.url === "string" && ev.url && prevBgTabUrl && normalizeNavUrl(prevBgTabUrl) !== normalizeNavUrl(ev.url)) {
            clearBgFreezeFramesForTab(chatId, cs, evTabId, ev.url, { forcePlaceholderSync: true });
          }
          if (prevActiveBgTabId && prevActiveBgTabId !== shared.activeBgTabId) {
            clearBgFreezeFramesForTab(chatId, cs, prevActiveBgTabId, "", { unboundOnly: true, forcePlaceholderSync: true });
          }
          if (!deliveredToServer && rec) {
            sendNavStateTelemetry(
              chatId,
              { url: rec.url, title: rec.title, loading: rec.loading, ...(explicitMakeActive ? { makeActive: true } : {}) },
              { source: "background", tabId: evTabId },
            );
          }
          reconcileBackgroundWorkbenchTabs(chatId, {
            activeCommand: false,
            prevActiveBgTabId,
            allowAutoFollowSwitch: explicitMakeActive,
          });
          return;
        }
        const prevLegacyBgUrl = String(shared.bgUrl || "").trim();
        if (typeof ev.url === "string" && ev.url) shared.bgUrl = ev.url;
        if (typeof ev.title === "string") shared.bgTitle = ev.title;
        shared.bgLoading = Boolean(ev.loading);
        if (ev.canGoBack !== undefined) shared.bgCanGoBack = Boolean(ev.canGoBack);
        if (ev.canGoForward !== undefined) shared.bgCanGoForward = Boolean(ev.canGoForward);
        if (typeof ev.error === "string") shared.bgError = ev.error;
        shared.bgUpdatedAt = Date.now();
        if (typeof ev.url === "string" && ev.url && prevLegacyBgUrl && normalizeNavUrl(prevLegacyBgUrl) !== normalizeNavUrl(ev.url)) {
          clearBgFreezeFramesForTab(chatId, cs, "", ev.url, { forcePlaceholderSync: true });
        }
        if (!deliveredToServer) {
          sendNavStateTelemetry(
            chatId,
            { url: shared.bgUrl, title: shared.bgTitle, loading: shared.bgLoading },
            { source: "background" },
          );
        }
        applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand: false });
        return;
      }
      const { tab, bt, stale } = resolveNativeForegroundTab(cs, evTabId);
      if (stale || !bt) return;
      if (typeof ev.url === "string" && ev.url) {
        const prevUrl = bt.url;
        bt.url = ev.url;
        if (tab) tab.url = ev.url;
        wb.nativeCurrentUrlByChat.set(nativeUrlKey(chatId, bt.tabId), ev.url);
        if (bt.freezeFrame && prevUrl && normalizeNavUrl(prevUrl) !== normalizeNavUrl(ev.url)) {
          clearBrowserTabFreezeFrame(bt);
          if (bt.nativeHideReason === "overlay") {
            syncNativePlaceholderState(chatId, bt.tabId, { mode: "overlay", url: ev.url });
          }
        }
      }
      if (typeof ev.title === "string") bt.title = ev.title;
      bt.loading = Boolean(ev.loading);
      bt.canGoBack = Boolean(ev.canGoBack);
      bt.canGoForward = Boolean(ev.canGoForward);
      bt.error = ev.error || "";
      const isActiveTab = !bt.tabId || cs.activeTabId === bt.tabId;
      updateBrowserToolbarInPlace(cs, chatId, {
        tabId: bt.tabId,
        syncBounds: isActiveTab && !isViewingBackground(bt.view) && !bt.serversDrawerOpen,
      });
      if (!deliveredToServer) {
        sendNavStateTelemetry(
          chatId,
          { url: bt.url, title: bt.title, loading: bt.loading },
          { source: "foreground", tabId: bt.tabId },
        );
      }
      return;
    }

    if (ev.type === "inspectModeChanged") {
      if (!cs) return;
      const src = ev.source === "background" || ev.source === "foreground" ? ev.source : "";
      if (src === "background") {
        const bgLookupId = evBgTabId || evTabId;
        const mappedBg = bgLookupId ? findMappedWorkbenchTabForBgTab(cs, bgLookupId) : null;
        const activeBt = mappedBg?.bt || (evTabId ? resolveNativeForegroundTab(cs, evTabId).bt : getActiveOrPendingBrowserTabState(cs));
        if (!activeBt || getDisplayedBrowserSlot(activeBt.view) !== "background") return;
        if (ev.enabled && activeBt.tabId && getBrowserTabs(cs).length > 0 && cs.activeTabId !== activeBt.tabId) {
          return;
        }
        activeBt.inspectMode = Boolean(ev.enabled);
        updateBrowserToolbarInPlace(cs, chatId, { tabId: activeBt.tabId, syncBounds: !activeBt.tabId || cs.activeTabId === activeBt.tabId });
        return;
      }
      const { bt, stale } = resolveNativeForegroundTab(cs, evTabId);
      if (stale || !bt) return;
      if (src && src !== getDisplayedBrowserSlot(bt.view)) {
        return;
      }
      if (evTabId && ev.enabled && getBrowserTabs(cs).length > 0 && cs.activeTabId !== bt.tabId) {
        return;
      }
      bt.inspectMode = Boolean(ev.enabled);
      updateBrowserToolbarInPlace(cs, chatId, { tabId: bt.tabId, syncBounds: !bt.tabId || cs.activeTabId === bt.tabId });
      return;
    }

    if (ev.type === "elementPicked") {
      const src = ev.source === "background" || ev.source === "foreground" ? ev.source : "";
      if (cs) {
        if (src === "background") {
          const bgLookupId = evBgTabId || evTabId;
          const mappedBg = bgLookupId ? findMappedWorkbenchTabForBgTab(cs, bgLookupId) : null;
          const activeBt = mappedBg?.bt || (evTabId ? resolveNativeForegroundTab(cs, evTabId).bt : getActiveOrPendingBrowserTabState(cs));
          if (!activeBt || getDisplayedBrowserSlot(activeBt.view) !== "background") return;
          if (activeBt.tabId && getBrowserTabs(cs).length > 0 && cs.activeTabId !== activeBt.tabId) {
            return;
          }
          void handleElementPicked(chatId, ev.element, ev.screenshotBase64 || "", activeBt.tabId || "");
          return;
        }
        const { bt, stale } = resolveNativeForegroundTab(cs, evTabId);
        if (stale || !bt) return;
        if (evTabId && getBrowserTabs(cs).length > 0 && cs.activeTabId !== bt.tabId) {
          return;
        }
        if (src && src !== getDisplayedBrowserSlot(bt.view)) {
          return;
        }
        void handleElementPicked(chatId, ev.element, ev.screenshotBase64 || "", bt.tabId || "");
        return;
      }
      void handleElementPicked(chatId, ev.element, ev.screenshotBase64 || "", evTabId);
      return;
    }
  }

  // ==================== Browser Console & Network Telemetry Pipeline ====================

  function sendNavStateTelemetry(chatId, navState, { source = "foreground", tabId = "" } = {}) {
    if (!B || !chatId || !navState) return;
    const cs = wb.chatStates.get(chatId);
    if (!cs) return;
    const slot = source === "background" ? "background" : "foreground";
    const sig = `${slot}|${tabId || ""}|${navState.url || ""}|${navState.title || ""}|${navState.loading ? 1 : 0}`;
    if (slot === "background") {
      if (cs.browserShared.lastBgNavSentSig === sig) return;
      cs.browserShared.lastBgNavSentSig = sig;
    } else {
      if (cs.browserShared.lastNavSentSig === sig) return;
      cs.browserShared.lastNavSentSig = sig;
    }
    B.api(`/api/chats/${encodeURIComponent(chatId)}/browser/telemetry`, {
      method: "POST",
      body: JSON.stringify({
        navState: { ...navState, source: slot },
        source: slot,
        ...(tabId ? { tabId } : {}),
      }),
    }).catch(() => {});
  }

  function flushTelemetryOutbox(chatId) {
    const cs = wb.chatStates.get(chatId);
    if (!cs || !B) return;
    if (cs.browser.telemetryFlushTimer) {
      clearTimeout(cs.browser.telemetryFlushTimer);
      cs.browser.telemetryFlushTimer = null;
    }
    const batch = cs.browser.telemetryOutbox.splice(0, 100);
    if (!batch.length) return;
    const fgEvents = [];
    const bgEvents = [];
    for (const item of batch) {
      if (item && item.telemetrySource === "background") bgEvents.push(item);
      else fgEvents.push(item);
    }
    if (fgEvents.length) {
      const navState = cs.browser.url
        ? { url: cs.browser.url, title: cs.browser.title || "", loading: Boolean(cs.browser.loading), source: "foreground" }
        : undefined;
      B.api(`/api/chats/${encodeURIComponent(chatId)}/browser/telemetry`, {
        method: "POST",
        body: JSON.stringify({ events: fgEvents, source: "foreground", ...(navState ? { navState } : {}) }),
      }).catch(() => {});
    }
    if (bgEvents.length) {
      const bgNavState = cs.browser.bgUrl
        ? { url: cs.browser.bgUrl, title: cs.browser.bgTitle || "", loading: Boolean(cs.browser.bgLoading), source: "background" }
        : undefined;
      B.api(`/api/chats/${encodeURIComponent(chatId)}/browser/telemetry`, {
        method: "POST",
        body: JSON.stringify({ events: bgEvents, source: "background", ...(bgNavState ? { navState: bgNavState } : {}) }),
      }).catch(() => {});
    }
  }

  const RESOURCE_RECONCILE_WINDOW_MS = 1500;

  function getNetworkEntryStatus(n) {
    const st = Number(n?.status);
    return Number.isFinite(st) && st > 0 ? st : 0;
  }

  function isNetworkEntryFailed(n) {
    if (!n || typeof n !== "object") return false;
    const st = getNetworkEntryStatus(n);
    return Boolean(n.failed) || st >= 400 || (st === 0 && n.kind !== "resource");
  }

  function getNetworkStatusPresentation(n) {
    const st = getNetworkEntryStatus(n);
    const isFail = isNetworkEntryFailed(n);
    const statusCls = isFail ? "s-err" : st >= 200 && st < 300 ? "s-2xx" : st >= 300 && st < 400 ? "s-3xx" : "s-other";
    const statusLabel = st > 0 ? String(st) : isFail ? "ERR" : "—";
    return { st, isFail, statusCls, statusLabel };
  }

  function reconcileResourceNetworkLog(list, ev) {
    if (!Array.isArray(list) || !ev || ev.kind !== "resource" || !ev.url) return false;
    const evStatus = getNetworkEntryStatus(ev);
    const evFailed = isNetworkEntryFailed(ev);
    const evTs = Number(ev.ts || 0);
    const evSlot = ev.telemetrySource === "background" || ev.source === "background" ? "background" : "foreground";

    for (let i = list.length - 1; i >= 0 && i >= list.length - 25; i--) {
      const existing = list[i];
      if (!existing || existing.kind !== "resource" || existing.url !== ev.url) continue;
      const exSlot = existing.telemetrySource === "background" || existing.source === "background" ? "background" : "foreground";
      if (exSlot !== evSlot) continue;
      if (Math.abs(evTs - Number(existing.ts || 0)) > RESOURCE_RECONCILE_WINDOW_MS) continue;

      const existingStatus = getNetworkEntryStatus(existing);
      const existingFailed = isNetworkEntryFailed(existing);

      // 1. Existing non-failed status-0 resource timing entry + incoming failure -> upgrade in place
      if (!existingFailed && existingStatus === 0 && evFailed) {
        existing.failed = true;
        existing.ok = false;
        if (evStatus > 0) existing.status = evStatus;
        if (ev.statusText) existing.statusText = ev.statusText;
        if (ev.error) existing.error = ev.error;
        if (!existing.durationMs && ev.durationMs) existing.durationMs = ev.durationMs;
        if (!existing.transferSize && ev.transferSize) existing.transferSize = ev.transferSize;
        if ((!existing.initiatorType || existing.initiatorType === "other" || existing.initiatorType === "resource") && ev.initiatorType) {
          existing.initiatorType = ev.initiatorType;
        }
        return true;
      }

      // 2. Existing failed resource + incoming status-0 non-failed PerformanceObserver entry -> enrich without clearing failure
      if (existingFailed && !evFailed && evStatus === 0) {
        if (!existing.durationMs && ev.durationMs) existing.durationMs = ev.durationMs;
        if (!existing.transferSize && ev.transferSize) existing.transferSize = ev.transferSize;
        return true;
      }

      // 3. Both failed for same URL within dedup window (e.g. DOM error status 0 + PerformanceObserver 404/500) -> merge into richer record
      if (existingFailed && evFailed && (existingStatus === 0 || evStatus === 0)) {
        if (existingStatus === 0 && evStatus > 0) {
          existing.status = evStatus;
          if (ev.statusText) existing.statusText = ev.statusText;
          if (ev.error) existing.error = ev.error;
        } else if (!existing.error && ev.error) {
          existing.error = ev.error;
        }
        if (!existing.durationMs && ev.durationMs) existing.durationMs = ev.durationMs;
        if (!existing.transferSize && ev.transferSize) existing.transferSize = ev.transferSize;
        return true;
      }
    }
    return false;
  }

  function formatFailedNetworkQuote(b) {
    const fails = (b?.networkLogs || []).filter((n) => isNetworkEntryFailed(n)).slice(-10);
    if (!fails.length) return "";
    const lines = fails.map((n) => {
      const code = getNetworkEntryStatus(n);
      const st = code > 0 ? code : "ERR";
      const reqUrl = redactSensitiveText(n.url || "", 512);
      const body = n.responseBodyPreview ? `\n  响应: ${redactSensitiveText(n.responseBodyPreview, 400)}` : "";
      const err = n.error ? `\n  错误: ${redactSensitiveText(n.error, 300)}` : "";
      return `- [${st}] ${String(n.method || "GET").toUpperCase()} ${reqUrl}${n.durationMs ? ` (${Math.round(n.durationMs)}ms)` : ""}${err}${body}`;
    });
    const safePage = redactSensitiveText(getDisplayedBrowserUrl(b) || b?.url || "当前页面", 512);
    return `浏览器网络异常请求（${safePage}）：\n\`\`\`text\n${lines.join("\n")}\n\`\`\`\n`;
  }

  function ingestLocalTelemetry(chatId, rawEvents, { source = "foreground", skipServerPost = false } = {}) {
    if (!chatId || !Array.isArray(rawEvents) || !rawEvents.length) return;
    const cs = getOrCreateChatState(chatId);
    const b = cs.browser;
    const slot = source === "background" ? "background" : "foreground";
    let urgent = false;

    for (const raw of rawEvents) {
      if (!raw || typeof raw !== "object") continue;
      const evSlot =
        raw.telemetrySource === "background" || (raw.category === "network" && raw.source === "background")
          ? "background"
          : raw.telemetrySource === "foreground"
            ? "foreground"
            : slot;
      const ev = { ...raw, telemetrySource: evSlot, _lid: raw.id || `lt_${wb.logSeq++}`, ts: Number(raw.ts || Date.now()) };
      if (ev.category === "network") {
        ev.source = evSlot;
        ev.url = redactSensitiveText(ev.url || "", 2048);
        ev.pageUrl = redactSensitiveText(ev.pageUrl || "", 2048);
        if (ev.error) ev.error = redactSensitiveText(ev.error, 1024);
        if (ev.requestBodyPreview) ev.requestBodyPreview = redactSensitiveText(ev.requestBodyPreview, 4096);
        if (ev.responseBodyPreview) ev.responseBodyPreview = redactSensitiveText(ev.responseBodyPreview, 4096);
        // Dedup noisy resource timing when fetch/xhr already recorded same URL & slot within 1500ms
        if (ev.kind === "resource" && ev.url) {
          const dup = b.networkLogs.slice(-25).some(
            (n) =>
              (n.kind === "fetch" || n.kind === "xhr") &&
              n.url === ev.url &&
              (n.telemetrySource || n.source || "foreground") === evSlot &&
              Math.abs((ev.ts || 0) - (n.ts || 0)) <= RESOURCE_RECONCILE_WINDOW_MS,
          );
          if (dup) continue;
        }
        const mergedResource = ev.kind === "resource" && ev.url ? reconcileResourceNetworkLog(b.networkLogs, ev) : false;
        if (!mergedResource) {
          b.networkLogs.push(ev);
          if (b.networkLogs.length > 300) b.networkLogs.splice(0, b.networkLogs.length - 300);
        }
        if (isNetworkEntryFailed(ev)) urgent = true;
      } else {
        ev.category = "console";
        ev.level = String(ev.level || "log").toLowerCase();
        ev.text = redactSensitiveText(ev.text || "", 4096);
        const rawArgs = Array.isArray(ev.argsPreview) ? ev.argsPreview.join(" ") : ev.argsPreview || "";
        ev.argsPreview = redactSensitiveText(rawArgs, 4096);
        if (ev.stack) ev.stack = redactSensitiveText(ev.stack, 4096);
        if (ev.source) ev.source = redactSensitiveText(ev.source, 512);
        if (ev.pageUrl) ev.pageUrl = redactSensitiveText(ev.pageUrl, 2048);
        b.consoleLogs.push(ev);
        if (b.consoleLogs.length > 300) b.consoleLogs.splice(0, b.consoleLogs.length - 300);
        if (ev.level === "error") urgent = true;
      }
      if (!skipServerPost) {
        b.telemetryOutbox.push({
          ...raw,
          telemetrySource: evSlot,
          ...(raw.category === "network" ? { source: evSlot } : {}),
        });
      }
    }

    if (!skipServerPost) {
      if (urgent || b.telemetryOutbox.length >= 20) {
        flushTelemetryOutbox(chatId);
      } else if (!b.telemetryFlushTimer) {
        b.telemetryFlushTimer = setTimeout(() => flushTelemetryOutbox(chatId), 350);
      }
    }

    if (isVisibleWorkbenchForChat(chatId)) {
      scheduleDevtoolsUpdate(chatId);
    }
  }

  async function hydrateBackgroundTabsIfNeeded(chatId, { force = false } = {}) {
    const cid = String(chatId || "").trim();
    if (!B || !cid || typeof B.api !== "function") return null;
    if (!force && wb.bgTabsHydratedChats.has(cid)) return null;
    const inFlight = wb.bgTabsHydratingChats.get(cid);
    if (inFlight && (!force || (inFlight.forced && Date.now() - inFlight.startedAt < 250))) {
      return inFlight.promise;
    }

    const seq = (wb.bgTabsHydrateSeqByChat.get(cid) || 0) + 1;
    wb.bgTabsHydrateSeqByChat.set(cid, seq);
    const reqStartedAt = Date.now();
    const startMutSeq = wb.bgMutationSeq;
    const hadStateBefore = wb.chatStates.has(cid);
    const prevCsRef = wb.chatStates.get(cid) || null;

    const reqPromise = (async () => {
      try {
        const res = await B.api(`/api/chats/${encodeURIComponent(cid)}/browser/tabs`).catch(() => null);
        if (wb.bgTabsHydrateSeqByChat.get(cid) !== seq) return null;
        if (hadStateBefore && wb.chatStates.get(cid) !== prevCsRef) return null;
        if (!res || res.ok === false) return null;
        if (B && Array.isArray(B.state?.chats) && B.state.chats.length > 0 && !getChatById(cid)) {
          return null;
        }
        wb.bgTabsHydratedChats.add(cid);

        const serverFgTabs = Array.isArray(res.foregroundTabs) ? res.foregroundTabs : null;
        const activeFgId = typeof res.activeForegroundTabId === "string" ? res.activeForegroundTabId.trim() : "";
        const fgNavState =
          res.foregroundNavState && typeof res.foregroundNavState === "object" ? res.foregroundNavState : null;
        if ((serverFgTabs && serverFgTabs.length > 0) || (activeFgId && (fgNavState?.url || fgNavState?.loading))) {
          applyServerForegroundTabsSnapshot(cid, {
            foregroundTabs: serverFgTabs,
            activeForegroundTabId: activeFgId,
            foregroundNavState: fgNavState,
            fromHydrate: true,
            alignActiveTab: true,
          });
        }

        const serverTabs = Array.isArray(res.tabs) ? res.tabs : null;
        const activeBgId = typeof res.activeBackgroundTabId === "string" ? res.activeBackgroundTabId.trim() : "";

        if (serverTabs && serverTabs.length > 0) {
          const existingCs = wb.chatStates.get(cid);
          const evictedTabIds = [];
          if (force && existingCs?.browserShared?.bgTabs instanceof Map && existingCs.browserShared.bgTabs.size > 0) {
            const serverIds = new Set(serverTabs.map((t) => String(t?.tabId || "").trim()).filter(Boolean));
            for (const [localBgId, localRec] of existingCs.browserShared.bgTabs.entries()) {
              if (!serverIds.has(localBgId) && !localRec?.busy && Number(localRec?._mutSeq || 0) < startMutSeq) {
                evictedTabIds.push(localBgId);
              }
            }
          }
          applyServerBackgroundTabsSnapshot(cid, {
            backgroundTabs: serverTabs,
            activeBackgroundTabId: activeBgId,
            evictedTabIds: evictedTabIds.length > 0 ? evictedTabIds : null,
            activeCommand: false,
            allowAutoFollowSwitch: false,
            fromHydrate: true,
          });
        } else if (serverTabs && serverTabs.length === 0) {
          const existingCs = wb.chatStates.get(cid);
          if (force && existingCs?.browserShared?.bgTabs instanceof Map && existingCs.browserShared.bgTabs.size > 0) {
            const staleIds = [];
            for (const [localBgId, localRec] of existingCs.browserShared.bgTabs.entries()) {
              if (!localRec?.busy && Number(localRec?._mutSeq || 0) < startMutSeq) {
                staleIds.push(localBgId);
              }
            }
            if (staleIds.length > 0) {
              applyServerBackgroundTabsSnapshot(cid, {
                backgroundTabs: [],
                activeBackgroundTabId: "",
                evictedTabIds: staleIds,
                activeCommand: false,
                allowAutoFollowSwitch: false,
                fromHydrate: true,
              });
            }
          } else if (res.backgroundNavState?.url) {
            const cs = existingCs || getOrCreateChatState(cid);
            const shared = cs.browserShared;
            if (!shared.bgUrl) {
              shared.bgUrl = String(res.backgroundNavState.url || "");
              shared.bgTitle = String(res.backgroundNavState.title || "");
              shared.bgLoading = Boolean(res.backgroundNavState.loading);
              shared.bgUpdatedAt = Number(res.backgroundNavState.updatedAt || Date.now());
              applyBackgroundUpdateToBrowserTabs(cid, { activeCommand: false });
            }
          }
        }
        return res;
      } catch {
        return null;
      } finally {
        if (wb.bgTabsHydratingChats.get(cid)?.promise === reqPromise) {
          wb.bgTabsHydratingChats.delete(cid);
        }
      }
    })();

    wb.bgTabsHydratingChats.set(cid, { promise: reqPromise, forced: Boolean(force), startedAt: reqStartedAt });
    return reqPromise;
  }

  async function hydrateTelemetryIfNeeded(chatId, { force = false } = {}) {
    if (!B || !chatId) return;
    void hydrateBackgroundTabsIfNeeded(chatId, { force });
    const cs = getOrCreateChatState(chatId);
    const b = cs.browser;
    if (!force && (b.telemetryHydrated || b.consoleLogs.length > 0 || b.networkLogs.length > 0)) return;
    b.telemetryHydrated = true;
    try {
      const [cRes, nRes] = await Promise.all([
        B.api(`/api/chats/${encodeURIComponent(chatId)}/browser/console?limit=200`).catch(() => null),
        B.api(`/api/chats/${encodeURIComponent(chatId)}/browser/network?limit=200`).catch(() => null),
      ]);
      if (Array.isArray(cRes?.entries) && (force || b.consoleLogs.length === 0)) {
        b.consoleLogs = cRes.entries.map((e) => ({ ...e, _lid: e.id || `lt_${wb.logSeq++}` })).slice(-300);
      }
      if (Array.isArray(nRes?.entries) && (force || b.networkLogs.length === 0)) {
        b.networkLogs = nRes.entries.map((e) => ({ ...e, _lid: e.id || `lt_${wb.logSeq++}` })).slice(-300);
      }
      if (isVisibleWorkbenchForChat(chatId)) {
        updateDevtoolsInPlace(chatId);
      }
    } catch {}
  }

  // ==================== Overview Card ====================

  function computeChatProgressStats(chat) {
    const members = chat?.members || [];
    const timeline = chat?.timeline || [];
    let toolCalls = 0;
    for (const item of timeline) {
      if (Array.isArray(item.workLog)) {
        for (const w of item.workLog) {
          if (w && w.kind !== "thinking") toolCalls++;
        }
      }
    }
    const busyMembers = [];
    let queuedCount = 0;
    let earliestStart = 0;
    for (const m of members) {
      const rt = m.runtime || {};
      if (Array.isArray(rt.liveWorkLog)) {
        for (const w of rt.liveWorkLog) {
          if (w && w.kind !== "thinking") toolCalls++;
        }
      }
      if ((rt.pendingCount || 0) > 0) queuedCount += Number(rt.pendingCount || 0);
      if (rt.busy || rt.inTurn) {
        busyMembers.push(m);
        if (rt.startedAt && (!earliestStart || rt.startedAt < earliestStart)) {
          earliestStart = rt.startedAt;
        }
      }
    }
    busyMembers.sort((a, b) => (a.runtime?.startedAt || Number.MAX_SAFE_INTEGER) - (b.runtime?.startedAt || Number.MAX_SAFE_INTEGER));

    let totalElapsedMs = 0;
    if (earliestStart) {
      totalElapsedMs = Math.max(0, Date.now() - earliestStart);
    } else {
      for (const item of timeline) {
        if (item.meta?.elapsedMs) totalElapsedMs += Number(item.meta.elapsedMs) || 0;
      }
    }

    const devCount = members.filter((m) => m.role === "dev").length;
    const qaCount = members.filter((m) => m.role === "qa").length;
    const roleParts = [];
    if (devCount > 0) roleParts.push(`${devCount} 研发`);
    if (qaCount > 0) roleParts.push(`${qaCount} 测试`);
    const roleSummary = roleParts.join(" · ");

    const rawBatch = chat?.activeDispatch && typeof chat.activeDispatch === "object" ? chat.activeDispatch : null;
    const batchTasks = Array.isArray(rawBatch?.tasks) ? rawBatch.tasks : [];
    const batchSummary = rawBatch && batchTasks.length
      ? {
          id: rawBatch.id || "",
          title: rawBatch.title || "",
          status: rawBatch.status || "running",
          total: batchTasks.length,
          done: batchTasks.filter((t) => t.status === "done").length,
          running: batchTasks.filter((t) => t.status === "running").length,
          failed: batchTasks.filter((t) => t.status === "error").length,
          aborted: batchTasks.filter((t) => t.status === "aborted").length,
          tasks: batchTasks,
        }
      : null;

    const activeLead = busyMembers[0] || null;
    const statusText = activeLead
      ? busyMembers.length > 1
        ? `${busyMembers.length} 位角色并行处理中`
        : `${activeLead.label}: ${(typeof B?.normalizeLiveActivityText === "function" ? B.normalizeLiveActivityText(activeLead.runtime?.lastActivity || "") : activeLead.runtime?.lastActivity) || "思考中…"}`
      : batchSummary && batchSummary.status === "completed"
        ? `分工已完成 · ${batchSummary.done}/${batchSummary.total}`
        : batchSummary && batchSummary.status === "partial_failed"
          ? `分工部分异常 · ${batchSummary.done}/${batchSummary.total}`
          : members.length
            ? roleSummary
              ? `已就绪 · ${roleSummary}`
              : `已就绪 · ${members.length} 位角色协作`
            : "空闲";

    return {
      toolCalls,
      busyCount: busyMembers.length,
      queuedCount,
      busyMembers,
      earliestStart,
      totalElapsedMs,
      statusText,
      roleSummary,
      batchSummary,
    };
  }

  function fmtCompactElapsed(ms) {
    const sec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    if (sec < 60) return `${sec}s`;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }

  function pathBaseName(rawPath) {
    const s = String(rawPath || "").trim();
    if (!s) return "";
    return s.split("/").filter(Boolean).pop() || (s.startsWith("/") ? "/" : s);
  }

  function isDirectoryResource(res) {
    if (!res || typeof res !== "object") return false;
    const subtype = String(res.subtype || "").trim().toLowerCase();
    const mime = String(res.mimeType || "").trim().toLowerCase();
    return subtype === "dir" || subtype === "directory" || subtype === "folder" || mime === "inode/directory";
  }

  function isDirectoryTab(chatId, cs, tab) {
    if (!tab || typeof tab !== "object") return false;
    if (tab.isDirectory) return true;
    if (tab.kind === "file" && tab.path) {
      const cached = cs?.fileCache?.get(tab.path);
      return Boolean(cached?.isDirectory || cached?.data?.kind === "directory");
    }
    if (tab.kind === "resource" && tab.resourceId) {
      const chat = getChatById(chatId);
      const r = chat ? getChatResources(chat, cs).find((x) => x.id === tab.resourceId) : null;
      return isDirectoryResource(r);
    }
    return false;
  }

  function resourceKindLabel(kindOrRes) {
    if (kindOrRes && typeof kindOrRes === "object") {
      if (isDirectoryResource(kindOrRes)) return "目录";
      return resourceKindLabel(kindOrRes.kind);
    }
    switch (kindOrRes) {
      case "doc": return "文档";
      case "test": return "测试";
      case "browser": return "页面";
      case "evidence": return "佐证";
      case "artifact": return "产物";
      default: return "资源";
    }
  }

  function cleanSingleLineText(raw, maxLen = 64) {
    const s = stripAnsi(String(raw ?? ""))
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (!s) return "";
    if (maxLen > 0 && s.length > maxLen) {
      return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
    }
    return s;
  }

  function formatCleanResourceTitle(res, { maxLen = 52, fallback = "未命名资源" } = {}) {
    const raw = String(res?.title || res?.path || res?.url || "").trim();
    if (!raw) return fallback;
    const lines = stripAnsi(raw)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let picked = lines[0] || raw;
    if (lines.length > 1) {
      const meaningful = lines.find((l) => !/^(set\s+-[a-z]+|cd\s+\S+|export\s+\S+|#.*)$/i.test(l));
      if (meaningful) picked = meaningful;
    }
    picked = picked.replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/i, "");
    return cleanSingleLineText(picked, maxLen) || fallback;
  }

  function getResourceDedupKey(res, cleanTitle) {
    if (!res || res.pinned) return `id:${res?.id || Math.random()}`;
    if (res.kind === "test") {
      const norm = String(cleanTitle || "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .replace(/\b\d{4,}\b/g, "#")
        .trim()
        .slice(0, 44);
      return `test:${norm}`;
    }
    if (res.path) return `path:${res.path}`;
    if (res.url) return `url:${res.url}`;
    return `other:${res.kind || ""}:${String(cleanTitle || "").toLowerCase()}`;
  }

  function getOverviewDiversityBucket(res) {
    if (!res || typeof res !== "object") return "";
    if (isDirectoryResource(res) || res.kind === "artifact") return "artifact";
    if (res.kind === "doc") return "doc";
    if (res.kind === "browser" || res.source === "preview_server") return "preview";
    if (res.kind === "evidence") return "evidence";
    return "";
  }

  function pickCompactRecentResources(resources, limit = 6) {
    const byRank = (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    const sorted = [...(resources || [])].sort(byRank);
    const seen = new Set();
    const unique = [];
    for (const r of sorted) {
      const cleanTitle = formatCleanResourceTitle(r, { maxLen: 48 });
      const key = getResourceDedupKey(r, cleanTitle);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ res: r, cleanTitle, key, bucket: getOverviewDiversityBucket(r) });
    }
    const picked = [];
    const pickedKeys = new Set();
    const covered = new Set();
    const take = (entry) => {
      if (picked.length >= limit || pickedKeys.has(entry.key)) return;
      picked.push(entry);
      pickedKeys.add(entry.key);
      if (entry.bucket) covered.add(entry.bucket);
    };
    for (const e of unique) { if (e.res.pinned) take(e); if (picked.length >= limit) break; }
    for (const e of unique) { if (e.bucket && !covered.has(e.bucket)) take(e); if (picked.length >= limit) break; }
    for (const e of unique) { take(e); if (picked.length >= limit) break; }
    picked.sort((a, b) => byRank(a.res, b.res));
    return { sorted, picked: picked.map(({ res, cleanTitle }) => ({ res, cleanTitle })) };
  }

  function resourceKindIcon(res) {
    if (isDirectoryResource(res)) return WB_SVG.folder;
    if (res?.kind === "test") return WB_SVG.test;
    if (res?.kind === "doc") return WB_SVG.doc;
    if (res?.kind === "browser") return WB_SVG.browser;
    if (res?.kind === "evidence") return WB_SVG.image;
    return WB_SVG.files;
  }

  function getLatestChatDiffSummary(chat, cs) {
    if (cs?.diffData?.summary) {
      const s = cs.diffData.summary;
      if (s.added || s.removed || s.files) return s;
    }
    const tl = chat?.timeline || [];
    for (let i = tl.length - 1; i >= 0; i--) {
      const d = tl[i]?.meta?.diffStats;
      if (d && (d.added || d.removed)) return { added: d.added || 0, removed: d.removed || 0, files: 0 };
    }
    return null;
  }

  let _lastOverviewFastRef = null;
  let _lastOverviewFastHost = null;
  let _lastOverviewFastAt = 0;

  function renderOverviewInto(chat, hostEl, { force = false } = {}) {
    if (!hostEl) return;
    const shouldShow = Boolean(chat && !isChatWorkbenchOpen(chat.id) && wb.overviewPinned && !B?.state?.splitView);
    if (!shouldShow) {
      if (hostEl.innerHTML) hostEl.innerHTML = "";
      wb.overviewSig = "";
      wb.overviewMenuOpen = false;
      _lastOverviewFastRef = null;
      _lastOverviewFastHost = null;
      return;
    }

    const nowMs = Date.now();
    if (
      !force &&
      _lastOverviewFastRef === chat &&
      _lastOverviewFastHost === hostEl &&
      hostEl.firstElementChild &&
      nowMs - _lastOverviewFastAt < 32
    ) {
      return;
    }
    _lastOverviewFastRef = chat;
    _lastOverviewFastHost = hostEl;
    _lastOverviewFastAt = nowMs;

    const cs = getOrCreateChatState(chat.id);
    const resources = getChatResources(chat, cs);
    const servers = getChatPreviewServers(chat, cs);
    const runningServers = servers.filter((s) => s.status === "running" || s.status === "starting");
    const overviewResources = getPrimaryChatResources(chat, cs);
    const { sorted: sortedRes, picked: recentRes } = pickCompactRecentResources(overviewResources, 6);
    const activePreviewDomain = runningServers[0]?.domain || getChatPreviewDomain(chat, cs);
    const members = chat.members || [];
    const progress = computeChatProgressStats(chat);
    const diffSum = getLatestChatDiffSummary(chat, cs);
    const batch = progress.batchSummary;

    const getProg = (m) => {
      if (B?.normalizeMemberProgress) return B.normalizeMemberProgress(m);
      const raw = m?.runtime?.progress;
      if (!raw || typeof raw !== "object") return null;
      const isMrGateway = m?.role === "mr_review" && m?.engine === "mr_gateway";
      if (raw.source === "phase" && !isMrGateway) {
        const st = String(raw.status || "idle").trim() || "idle";
        if (st === "idle") {
          return { percent: 0, source: "idle", status: "idle", currentStepIndex: 0, totalSteps: 0, completedSteps: 0, remainingSteps: 0, remainingAfterCurrent: 0, currentStepTitle: "", currentDetail: "", remainingSummary: "", steps: [], updatedAt: 0 };
        }
        const legacyTitles = new Set(["准备上下文", "勘察代码", "编写修改", "自测检查", "汇总交付", "准备环境", "路径探索", "实测验证", "异常排查", "输出报告", "准备分支", "拉取 Diff", "深度审查", "结论核准", "调研分析", "执行任务"]);
        const rawDetail = String(raw.currentDetail || "").trim();
        const rawTitle = String(raw.currentStepTitle || "").trim();
        const cleanDetail = rawDetail && rawDetail !== rawTitle && !legacyTitles.has(rawDetail) ? rawDetail : "";
        const fallbackDetail = st === "queued" ? "排队等待处理" : st === "done" ? "已完成" : st === "aborted" ? "已中止" : st === "error" ? "执行失败" : "思考中…";
        return {
          ...raw,
          percent: null,
          source: "activity",
          status: st,
          currentStepIndex: 0,
          totalSteps: 0,
          completedSteps: 0,
          remainingSteps: 0,
          remainingAfterCurrent: 0,
          currentStepTitle: "",
          currentDetail: cleanDetail || fallbackDetail,
          remainingSummary: "",
          steps: [],
        };
      }
      return raw;
    };
    const getVer = (m) => (B?.normalizeMemberVerification ? B.normalizeMemberVerification(m) : m?.runtime?.verification || null);
    const getProgSig = (m) => {
      if (B?.computeMemberProgressSig) return B.computeMemberProgressSig(m);
      const p = getProg(m);
      const v = m?.runtime?.verification;
      return `${p?.source || ""}:${p?.percent ?? ""}:${p?.currentStepIndex || 0}:${p?.status || ""}:${p?.currentDetail || ""}:${p?.remainingSummary || ""}:${v?.status || ""}:${v?.attempts || 0}`;
    };

    const busyIdSet = new Set(progress.busyMembers.map((m) => m.id));
    const verifyRank = { failed: 0, retrying: 1, checking: 2 };
    const verifiedMembers = members
      .map((m) => ({ m, ver: getVer(m), prog: getProg(m) }))
      .filter(({ m, ver }) => !busyIdSet.has(m.id) && ver && (ver.status === "failed" || ver.status === "retrying" || ver.status === "checking"))
      .sort(
        (a, b) =>
          (verifyRank[a.ver.status] ?? 9) - (verifyRank[b.ver.status] ?? 9) ||
          (b.ver.checkedAt || 0) - (a.ver.checkedAt || 0),
      )
      .slice(0, 2);

    const hasActiveBatch = Boolean(
      batch &&
        batch.total > 0 &&
        (batch.status === "running" || batch.running > 0 || batch.status === "partial_failed" || batch.failed > 0),
    );
    const hasActiveProgress = progress.busyMembers.length > 0 || hasActiveBatch || verifiedMembers.length > 0;

    const sig = [
      chat.id,
      members.length,
      progress.busyCount,
      progress.queuedCount,
      hasActiveProgress ? 1 : 0,
      hasActiveProgress ? progress.statusText : "",
      members
        .map((m) => `${m.id}:${m.label}:${m.specialty || ""}:${m.currentTask || ""}:${m.runtime?.busy ? 1 : 0}:${m.runtime?.lastActivity || ""}:${m.runtime?.pendingCount || 0}:${m.runtime?.startedAt || 0}:${getProgSig(m)}`)
        .join(","),
      hasActiveBatch && batch ? `${batch.id}:${batch.status}:${batch.done}/${batch.total}:${batch.failed}:${batch.aborted}:${batch.title}` : "",
      chat.teamStats ? `${chat.teamStats.devCount}:${chat.teamStats.qaCount}:${chat.teamStats.dynamicCount}` : "",
      diffSum ? `${diffSum.files}:${diffSum.added}:${diffSum.removed}` : "",
      runningServers.length,
      activePreviewDomain,
      recentRes.map(({ res: r, cleanTitle }) => `${r.id}:${r.subtype || ""}:${r.status || ""}:${r.pinned ? 1 : 0}:${r.memberLabel || ""}:${cleanTitle}`).join(","),
      sortedRes.length,
      wb.overviewMenuOpen ? 1 : 0,
    ].join("|");

    if (!force && wb.overviewSig === sig && hostEl.firstElementChild) {
      // Only update elapsed clocks in place
      hostEl.querySelectorAll("[data-ov-worker-elapsed]").forEach((wEl) => {
        const ws = Number(wEl.getAttribute("data-ov-start") || 0);
        if (ws > 0) wEl.textContent = fmtCompactElapsed(Date.now() - ws);
      });
      return;
    }
    wb.overviewSig = sig;

    const diffBadge = diffSum
      ? diffSum.added || diffSum.removed
        ? `<span class="diff-stat"><span class="diff-add">+${diffSum.added || 0}</span><span class="diff-del">-${diffSum.removed || 0}</span></span>`
        : diffSum.files
          ? `<span class="wb-ov-item-count">${diffSum.files}</span>`
          : ""
      : "";

    const resSectionHtml = recentRes.length
      ? `
        <div class="wb-ov-section" data-ov-res-section>
          <div class="wb-ov-sec-head">
            <span>对话资源</span>
            ${sortedRes.length > recentRes.length ? `<button type="button" class="wb-ov-link-btn" data-ov-open="resources">全部 ${sortedRes.length}</button>` : `<button type="button" class="wb-ov-link-btn" data-ov-open="resources">管理</button>`}
          </div>
          <div class="wb-ov-res-list">
          ${recentRes
            .map(({ res: r, cleanTitle }) => {
              const isFailedTest = r.kind === "test" && (r.status === "fail" || r.status === "failed");
              const authorLabel = cleanSingleLineText(r.memberLabel || "", 32);
              const rowTip = cleanSingleLineText(`${r.summary || r.title || r.path || r.url || ""}${authorLabel ? ` · ${authorLabel}` : ""}`, 180);
              return `
            <button type="button" class="wb-ov-res-row${authorLabel ? " has-author" : ""}" data-ov-res="${esc(r.id)}" title="${esc(rowTip)}">
              <span class="wb-ov-item-icon${isFailedTest ? " is-error" : ""}">${resourceKindIcon(r)}</span>
              <span class="wb-ov-res-main">
                <span class="wb-ov-res-top">
                  <span class="wb-ov-res-title">${esc(cleanTitle)}</span>
                  <span class="wb-ov-res-kind${isFailedTest ? " is-error" : ""}">${esc(resourceKindLabel(r))}</span>
                </span>
                ${authorLabel ? `<span class="wb-ov-res-author">${esc(authorLabel)}</span>` : ""}
              </span>
            </button>`;
            })
            .join("")}
          </div>
        </div>`
      : "";

    const renderOvVerifyPill = (ver) => {
      if (!ver || ver.status === "idle") return "";
      if (ver.status === "retrying") return `<span class="wb-ov-verify-pill is-retrying">↻ ${ver.attempts || 1}/${ver.maxAttempts || 2}</span>`;
      if (ver.status === "failed") return '<span class="wb-ov-verify-pill is-failed">需介入</span>';
      if (ver.status === "checking") return '<span class="wb-ov-verify-pill is-checking">核验中</span>';
      return "";
    };

    const verifyRowsHtml = verifiedMembers.length
      ? `<div class="wb-ov-verify-list">
           ${verifiedMembers
             .map(({ m, ver, prog }) => {
               const verTip = B?.formatVerificationTooltip
                 ? B.formatVerificationTooltip(ver)
                 : [ver.summary, ...(ver.issues || [])].filter(Boolean).join("\n");
               const stepTip = prog?.currentStepTitle ? `\n步骤: ${B?.formatMemberStepHeadline ? B.formatMemberStepHeadline(prog) : prog.currentStepTitle}` : "";
               const tip = `${m.label}${verTip ? `\n${verTip}` : ""}${stepTip}`;
               return `
               <button type="button" class="wb-ov-verify-row is-${esc(ver.status)}" data-ov-jump-worker="${esc(m.id)}" title="${esc(tip)}">
                 <span class="wb-ov-verify-name">${esc(m.label)}</span>
                 ${renderOvVerifyPill(ver)}
               </button>`;
             })
             .join("")}
         </div>`
      : "";

    const idleStatusTone = batch?.status === "partial_failed" ? "is-error" : "";
    const progressSectionHtml = hasActiveProgress
      ? `
        <div class="wb-ov-progress" data-ov-progress>
          <div class="wb-ov-progress-head">
            <span>任务进度</span>
            ${
              hasActiveBatch && batch && batch.total > 0
                ? `<span class="wb-ov-batch-pill is-${esc(batch.status)}" style="margin-left:auto;" title="${esc(batch.title || "当前并行分工批次")}">${batch.done}/${batch.total}</span>`
                : progress.busyCount > 1
                  ? `<span class="wb-ov-parallel-pill" style="margin-left:auto;">${progress.busyCount} 并行</span>`
                  : ""
            }
          </div>
          ${
            progress.busyMembers.length > 0
              ? `<div class="wb-ov-workers">
                   ${progress.busyMembers
                     .map((m) => {
                       const rt = m.runtime || {};
                       const prog = getProg(m);
                       const ver = getVer(m);
                       const pct = prog && typeof prog.percent === "number" ? prog.percent : null;
                       const tone = B?.getProgressToneClass ? B.getProgressToneClass(prog, ver, m) : "is-running";
                       const startedAt = rt.startedAt || 0;
                       const elapsedStr = startedAt ? fmtCompactElapsed(Date.now() - startedAt) : "";
                       const qCount = rt.pendingCount || 0;
                       const stepSub = B?.formatCompactRemainingHint ? B.formatCompactRemainingHint(prog) : "";
                       const activity = (typeof B?.normalizeLiveActivityText === "function" ? B.normalizeLiveActivityText(stepSub || prog?.currentDetail || rt.lastActivity || "") : (stepSub || prog?.currentDetail || rt.lastActivity || "")) || m.currentTask || "思考中…";
                       const verTip = ver && ver.status !== "idle" && B?.formatVerificationTooltip ? `\n${B.formatVerificationTooltip(ver)}` : "";
                       const fullTip = [
                         `点击定位 ${m.label}`,
                         pct !== null ? `进度 ${pct}%` : "",
                         prog?.remainingSummary || activity,
                       ]
                         .filter(Boolean)
                         .join(" · ") + verTip;
                       const showVerFlag = Boolean(ver && (ver.status === "retrying" || ver.status === "failed"));
                       return `
                       <button type="button" class="wb-ov-worker-row" data-ov-jump-worker="${esc(m.id)}" title="${esc(fullTip)}">
                         <span class="wb-ov-worker-name">${esc(m.label)}</span>
                         ${showVerFlag ? `<span class="wb-ov-worker-flag is-${esc(ver.status)}" aria-label="${ver.status === "failed" ? "需介入" : "重试中"}"></span>` : ""}
                         ${qCount > 0 ? `<span class="wb-ov-worker-q">排${qCount}</span>` : ""}
                         <span class="wb-ov-worker-trail">
                           ${pct !== null ? `<span class="wb-ov-worker-pct ${ver?.status === "retrying" ? "is-retrying" : tone === "is-error" ? "is-error" : ""}">${pct}%</span>` : ""}
                           ${elapsedStr ? `<span class="wb-ov-worker-time" data-ov-worker-elapsed data-ov-start="${startedAt}">${elapsedStr}</span>` : ""}
                         </span>
                         ${
                           pct !== null
                             ? `<span class="wb-ov-worker-bar" aria-hidden="true"><span class="wb-ov-worker-bar-fill ${tone}" style="width:${pct}%"></span></span>`
                             : ""
                         }
                       </button>`;
                     })
                     .join("")}
                 </div>`
              : hasActiveBatch
                ? `<div class="wb-ov-status-line">
                     <span class="wb-ov-status-text ${idleStatusTone}" title="${esc(progress.statusText)}">${esc(progress.statusText)}</span>
                   </div>`
                : ""
          }
          ${verifyRowsHtml}
        </div>`
      : "";

    hostEl.innerHTML = `
      <div class="wb-overview-card" data-wb-overview-card>
        <div class="wb-ov-head">
          <span class="wb-ov-title">概览</span>
          <div class="wb-ov-head-actions">
            <button type="button" class="wb-ov-icon-btn active" data-ov-unpin title="取消固定" aria-label="取消固定">
              ${WB_SVG.pin}
            </button>
            <button type="button" class="wb-ov-icon-btn" data-ov-menu-btn title="更多操作" aria-label="更多操作">
              ${WB_SVG.dots}
            </button>
            <div class="wb-ov-menu ${wb.overviewMenuOpen ? "" : "hidden"}" data-ov-menu>
              <button type="button" class="wb-ov-menu-item" data-ov-act="expand">${WB_SVG.panel}<span>展开工作台</span></button>
              <button type="button" class="wb-ov-menu-item" data-ov-open="resources">${WB_SVG.resources}<span>资源中心</span></button>
              <button type="button" class="wb-ov-menu-item" data-ov-act="add-resource">${WB_SVG.plus}<span>手动添加资源</span></button>
              <button type="button" class="wb-ov-menu-item" data-ov-act="collapse">${WB_SVG.close}<span>收起</span></button>
            </div>
          </div>
        </div>

        <nav class="wb-ov-nav">
          <button type="button" class="wb-ov-item" data-ov-open="review">
            <span class="wb-ov-item-icon">${WB_SVG.review}</span>
            <span class="wb-ov-item-label">变更评审</span>
            <span class="wb-ov-item-trail">
              ${diffBadge}
              <span class="wb-ov-item-chev" aria-hidden="true">${WB_SVG.chevRight}</span>
            </span>
          </button>
          <button type="button" class="wb-ov-item" data-ov-open="files">
            <span class="wb-ov-item-icon">${WB_SVG.files}</span>
            <span class="wb-ov-item-label">文件</span>
            <span class="wb-ov-item-trail">
              <span class="wb-ov-item-chev" aria-hidden="true">${WB_SVG.chevRight}</span>
            </span>
          </button>
          <button type="button" class="wb-ov-item" data-ov-open="browser" ${runningServers.length && activePreviewDomain ? `title="运行中: https://${esc(activePreviewDomain)}"` : ""}>
            <span class="wb-ov-item-icon">${WB_SVG.browser}</span>
            <span class="wb-ov-item-label">浏览器</span>
            <span class="wb-ov-item-trail">
              ${
                runningServers.length
                  ? activePreviewDomain
                    ? `<span class="wb-ov-domain-pill">${esc(activePreviewDomain.split(".")[0])}</span>`
                    : `<span class="wb-ov-item-count">${runningServers.length}</span>`
                  : ""
              }
              <span class="wb-ov-item-chev" aria-hidden="true">${WB_SVG.chevRight}</span>
            </span>
          </button>
          <button type="button" class="wb-ov-item" data-ov-open="terminal">
            <span class="wb-ov-item-icon">${WB_SVG.terminal}</span>
            <span class="wb-ov-item-label">终端</span>
            <span class="wb-ov-item-trail">
              <span class="wb-ov-item-chev" aria-hidden="true">${WB_SVG.chevRight}</span>
            </span>
          </button>
          <button type="button" class="wb-ov-item" data-ov-open="members">
            <span class="wb-ov-item-icon">${WB_SVG.members}</span>
            <span class="wb-ov-item-label">群成员</span>
            <span class="wb-ov-item-trail">
              ${
                progress.busyCount > 0
                  ? `<span class="wb-ov-busy-ratio">${progress.busyCount}/${members.length}</span>`
                  : `<span class="wb-ov-item-count">${members.length}</span>`
              }
              <span class="wb-ov-item-chev" aria-hidden="true">${WB_SVG.chevRight}</span>
            </span>
          </button>
        </nav>

        ${resSectionHtml}
        ${progressSectionHtml}
      </div>`;

    hostEl.querySelector("[data-ov-unpin]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      setOverviewPinned(false);
    });

    hostEl.querySelector("[data-ov-menu-btn]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      wb.overviewMenuOpen = !wb.overviewMenuOpen;
      hostEl.querySelector("[data-ov-menu]")?.classList.toggle("hidden", !wb.overviewMenuOpen);
    });

    hostEl.querySelectorAll("[data-ov-act]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const act = btn.getAttribute("data-ov-act");
        wb.overviewMenuOpen = false;
        if (act === "expand") openWorkbench(chat.id);
        else if (act === "add-resource") {
          const st = getOrCreateChatState(chat.id);
          st.addResourceOpen = true;
          openWorkbenchTab(chat.id, { kind: "resources", title: "资源中心" });
        } else if (act === "collapse") {
          setOverviewPinned(false);
        }
      });
    });

    hostEl.querySelectorAll("[data-ov-open]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        wb.overviewMenuOpen = false;
        const k = btn.getAttribute("data-ov-open");
        const titles = { review: "变更评审", files: "文件", browser: "浏览器", terminal: "终端", members: "群成员", resources: "资源中心" };
        if (k === "browser" && !getDisplayedBrowserUrl(cs.browser) && runningServers[0]?.url) {
          openWorkbenchTab(chat.id, { kind: "browser", url: runningServers[0].url, title: runningServers[0].label || shortUrlTitle(runningServers[0].url) });
          return;
        }
        openWorkbenchTab(chat.id, { kind: k, title: titles[k] || k });
      });
    });

    hostEl.querySelectorAll("[data-ov-res]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rid = btn.getAttribute("data-ov-res");
        const r = resources.find((x) => x.id === rid);
        if (r) openResourceItem(chat.id, r);
      });
    });

    hostEl.querySelectorAll("[data-ov-jump-worker]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mid = btn.getAttribute("data-ov-jump-worker");
        if (mid) B?.focusMemberInChat?.(chat.id, mid);
      });
    });
  }

  function setOverviewPinned(pinned) {
    wb.overviewPinned = Boolean(pinned);
    saveLS(LS_OVERVIEW_PINNED, wb.overviewPinned);
    wb.overviewMenuOpen = false;
    syncHostLayout();
    B?.renderWorkspace?.({ force: true });
    if (!wb.overviewPinned) {
      B?.showToast?.("已收起概览卡片，可从顶栏「工作台」随时恢复");
    }
  }

  // ==================== Workbench Shell & Tab Management ====================

  function openWorkbench(chatId) {
    const cid = chatId || getCurrentActiveChatId();
    if (!cid) return;
    const cs = getOrCreateChatState(cid);
    const activeView = B?.state?.activeView;
    const isForeignChat = Boolean(activeView && (activeView.kind !== "chat" || activeView.id !== cid));

    if (cs.tabs.length) {
      if (!isForeignChat && B?.state?.splitView) {
        B.closeSplitViewForWorkbench?.();
      }
      cs.open = true;
      ensureChatTabsNormalized(cs);
      if (isForeignChat) return;

      const prevCid = wb.activeChatId;
      if (prevCid && prevCid !== cid) {
        resetInspectModeForChat(prevCid);
        hideNativeBrowserImmediately(prevCid, { force: true });
      }
      wb.activeChatId = cid;
      wb.overviewMenuOpen = false;
      syncHostLayout();
      const renderRes = renderWorkbenchShell({ forceBody: false });
      updateTopbarWorkbenchButton();
      void hydrateBackgroundTabsIfNeeded(cid);
      if (renderRes?.rendered) {
        triggerTabDataLoad(cid, cs.tabs.find((t) => t.id === cs.activeTabId));
      } else {
        const chat = getChatById(cid);
        if (chat) onChatUpdated(chat, { syncWatches: false });
      }
    } else {
      openWorkbenchTab(cid, { kind: "launcher", title: "新标签页" });
    }
  }

  function onLeavingActiveTab(chatId, cs, prevTabId, nextTabId = "") {
    if (!cs || !prevTabId || prevTabId === nextTabId) return;
    closeSlotDropdowns(chatId, { syncBounds: false });
    const prevTab = cs.tabs.find((t) => t && t.id === prevTabId) || null;
    const wasBrowser = prevTab?.kind === "browser" || Boolean(cs.browserTabs?.has(prevTabId));
    if (!wasBrowser) return;
    const slot = getChatSlot(chatId);
    if (slot) {
      snapshotForegroundIframeScrollForPane(slot, prevTabId);
      const prevPaneEntry = slot.browserPanes?.get(prevTabId) || null;
      pauseRemoteStageForPane(prevPaneEntry, { closeAfterMs: 30000 });
      const prevPaneEl = prevPaneEntry?.paneEl;
      if (prevPaneEl && typeof prevPaneEl.querySelectorAll === "function") {
        prevPaneEl.querySelectorAll("[data-wb-url-dropdown]").forEach((m) => m.classList?.add?.("hidden"));
        prevPaneEl.querySelectorAll("[data-wb-browser-more-menu]").forEach((m) => m.classList?.add?.("hidden"));
        prevPaneEl.querySelectorAll("[data-wb-browser-more-btn]").forEach((b) => b.setAttribute?.("aria-expanded", "false"));
        prevPaneEl.querySelectorAll("[data-wb-softlock-menu]").forEach((m) => m.classList?.add?.("hidden"));
        prevPaneEl.querySelectorAll("[data-wb-softlock-btn]").forEach((b) => b.setAttribute?.("aria-expanded", "false"));
      }
    }
    if (cs.browserTabs?.get(prevTabId)?.inspectMode) {
      resetInspectModeForChat(chatId, prevTabId);
    }
  }

  function openWorkbenchTab(chatId, tabSpec, { replaceLauncher = true } = {}) {
    const cid = chatId || getCurrentActiveChatId();
    if (!cid) return;
    const cs = getOrCreateChatState(cid);
    const activeView = B?.state?.activeView;
    const isForeignChat = Boolean(activeView && (activeView.kind !== "chat" || activeView.id !== cid));

    // Mutually exclusive with 2-chat split view (only when targeting current visible chat)
    if (!isForeignChat && B?.state?.splitView) {
      B.closeSplitViewForWorkbench?.();
    }

    cs.open = true;

    const prevActiveTabId = cs.activeTabId;
    const activeTabBefore = cs.tabs.find((t) => t && t.id === cs.activeTabId) || null;
    const specKind = tabSpec?.kind || "launcher";
    const requestedUrl = specKind === "browser" && tabSpec?.url ? normalizeNavUrl(tabSpec.url) : "";
    const forceNewTab = Boolean(tabSpec?.newTab);
    const fromLauncher = Boolean(tabSpec?.fromLauncher);
    const existingBrowserTabs = specKind === "browser" ? getBrowserTabs(cs) : [];
    const hasMultiBg = Boolean(cs.browserShared?.bgTabs instanceof Map && cs.browserShared.bgTabs.size > 0);
    const curBgUrl = specKind === "browser" ? normalizeNavUrl(cs.browserShared.bgUrl || "") : "";

    const applyUrlToBrowserTab = (tab, bt, url, { hadOtherAutoSync = false } = {}) => {
      if (!url || !bt) return;
      if (!forceNewTab && !hasMultiBg && curBgUrl && url === curBgUrl) {
        bt.autoSyncBg = true;
        bt.bgManualPause = false;
        bt.bgFollowDetached = false;
        setBrowserViewingBackground(cid, true, tab.id);
        bt.serversDrawerOpen = false;
      } else {
        setBrowserViewingBackground(cid, false, tab.id);
        if (hadOtherAutoSync) {
          bt.autoSyncBg = false;
          bt.bgManualPause = false;
          bt.bgFollowDetached = false;
        } else if (cs.browserShared.bgBusy) {
          if (bt.autoSyncBg) {
            bt.autoSyncBg = false;
            bt.bgManualPause = true;
          }
          bt.bgFollowDetached = false;
        } else if (bt.autoSyncBg) {
          bt.bgFollowDetached = true;
        }
        bt.url = url;
        bt.freezeFrame = null;
        bt.error = "";
        bt.serversDrawerOpen = false;
        bt.navNonce++;
      }
      tab.url = getDisplayedBrowserUrl(bt.view) || url;
      tab.title = normalizeStandardTabTitle(
        "browser",
        tabSpec.title || shortUrlTitle(getDisplayedBrowserUrl(bt.view)) || "浏览器",
      );
    };

    // Reuse singleton tabs (review, files, resources, members, terminal, file if same path, resource if same resourceId, launcher when replaceLauncher !== false).
    // Browser tabs support multiple independent tabs per chat.
    let existing = null;
    if (["review", "files", "resources", "members", "terminal"].includes(specKind)) {
      existing = cs.tabs.find((t) => t.kind === specKind);
    } else if (specKind === "file" && tabSpec.path) {
      existing = cs.tabs.find((t) => t.kind === "file" && t.path === tabSpec.path);
    } else if (specKind === "resource" && tabSpec.resourceId) {
      existing = cs.tabs.find((t) => t.kind === "resource" && t.resourceId === tabSpec.resourceId);
    } else if (specKind === "browser") {
      if (forceNewTab || (fromLauncher && !requestedUrl)) {
        existing = null;
      } else if (requestedUrl) {
        existing =
          existingBrowserTabs.find((t) => {
            const bt = cs.browserTabs.get(t.id);
            return bt && normalizeNavUrl(getDisplayedBrowserUrl(bt.view)) === requestedUrl;
          }) || null;
        if (!existing && !fromLauncher) {
          existing = existingBrowserTabs.find((t) => isBlankBrowserTab(cs, t)) || null;
        }
      } else {
        existing = getActiveBrowserTab(cs) || existingBrowserTabs[existingBrowserTabs.length - 1] || null;
      }
    } else if (specKind === "launcher" && replaceLauncher !== false) {
      existing = cs.tabs.find((t) => t.kind === "launcher");
    }

    if (existing) {
      if (tabSpec.isDirectory) existing.isDirectory = true;
      if (!existing.path && tabSpec.path) existing.path = tabSpec.path;
      if (prevActiveTabId && prevActiveTabId !== existing.id) {
        onLeavingActiveTab(cid, cs, prevActiveTabId, existing.id);
      }
      if (specKind === "browser") {
        const bt = ensureBrowserTabState(cs, existing.id);
        if (requestedUrl) {
          const alreadyShowingSame = normalizeNavUrl(getDisplayedBrowserUrl(bt.view)) === requestedUrl;
          if (alreadyShowingSame) {
            if (bt.serversDrawerOpen) bt.serversDrawerOpen = false;
            if (!hasMultiBg && curBgUrl && requestedUrl === curBgUrl && !isViewingBackground(bt.view)) {
              bt.autoSyncBg = true;
              bt.bgManualPause = false;
              bt.bgFollowDetached = false;
              setBrowserViewingBackground(cid, true, existing.id);
            }
          } else {
            applyUrlToBrowserTab(existing, bt, requestedUrl, {
              hadOtherAutoSync: hasAutoSyncBrowserTab(cs, existing.id),
            });
          }
        }
        cs.activeBrowserTabId = existing.id;
      }
      cs.activeTabId = existing.id;
    } else {
      const kind = specKind;
      const newTab = {
        id: `tab-${wb.tabSeq++}`,
        kind,
        title: normalizeStandardTabTitle(kind, tabSpec.title || defaultTabTitle(tabSpec)),
        path: tabSpec.path || "",
        resourceId: tabSpec.resourceId || "",
        url: requestedUrl || tabSpec.url || "",
        isDirectory: Boolean(tabSpec.isDirectory),
      };
      if (prevActiveTabId && prevActiveTabId !== newTab.id) {
        onLeavingActiveTab(cid, cs, prevActiveTabId, newTab.id);
      }
      if (kind === "browser") {
        const isFirstBrowserTab = existingBrowserTabs.length === 0;
        const otherHasAutoSync = hasAutoSyncBrowserTab(cs);
        const bt = isFirstBrowserTab
          ? ensureBrowserTabState(cs, newTab.id)
          : ensureBrowserTabState(cs, newTab.id, {
              autoSyncBg: !otherHasAutoSync && !hasMultiBg,
              bgManualPause: false,
              viewingBackground: false,
              bgFollowDetached: false,
            });
        if (requestedUrl) {
          applyUrlToBrowserTab(newTab, bt, requestedUrl, {
            hadOtherAutoSync: otherHasAutoSync,
          });
        } else {
          const inheritedUrl = getDisplayedBrowserUrl(bt.view);
          if (inheritedUrl) {
            newTab.url = inheritedUrl;
            newTab.title = normalizeStandardTabTitle(
              "browser",
              tabSpec.title || getDisplayedBrowserTitle(bt.view) || shortUrlTitle(inheritedUrl) || "浏览器",
            );
          }
        }
        cs.activeBrowserTabId = newTab.id;
      }
      if (replaceLauncher && activeTabBefore?.kind === "launcher" && kind !== "launcher") {
        const idx = cs.tabs.indexOf(activeTabBefore);
        if (idx >= 0) cs.tabs.splice(idx, 1, newTab);
        else cs.tabs.push(newTab);
      } else {
        cs.tabs.push(newTab);
      }
      cs.activeTabId = newTab.id;
    }

    if (isForeignChat) return;

    const prevCid = wb.activeChatId;
    if (prevCid && prevCid !== cid) {
      resetInspectModeForChat(prevCid);
      hideNativeBrowserImmediately(prevCid, { force: true });
    }
    wb.activeChatId = cid;
    wb.overviewMenuOpen = false;

    syncHostLayout();
    const renderRes = renderWorkbenchShell({ forceBody: false });
    updateTopbarWorkbenchButton();
    void hydrateBackgroundTabsIfNeeded(cid);
    if (renderRes?.rendered) {
      triggerTabDataLoad(cid, cs.tabs.find((t) => t.id === cs.activeTabId));
    } else {
      const chat = getChatById(cid);
      if (chat) onChatUpdated(chat);
    }
  }

  function suspendWorkbench() {
    if (typeof wb.dragCleanup === "function") {
      wb.dragCleanup();
    }
    const prevCid = wb.activeChatId;
    wb.overviewMenuOpen = false;
    if (prevCid) {
      closeSlotDropdowns(prevCid, { syncBounds: false });
      pauseRemoteStagesForChat(prevCid, { closeAfterMs: 15000 });
      resetInspectModeForChat(prevCid);
      hideNativeBrowserImmediately(prevCid, { force: true });
    } else {
      hideNativeBrowserImmediately("", { force: true });
    }
    syncActiveChatSlotVisibility("");
    const ws = document.getElementById("workspaceMain");
    const pane = document.getElementById("workbenchPane");
    if (ws) ws.classList.remove("workbench-active");
    if (pane) pane.classList.add("hidden");
    if (typeof window !== "undefined") window.WorkbenchLockedUse?.syncTopBannerOffsets?.();
    updateTopbarWorkbenchButton();
  }

  function hideWorkbench(chatId = "") {
    const targetCid = chatId || wb.activeChatId || getCurrentActiveChatId();
    if (targetCid) {
      const targetCs = wb.chatStates.get(targetCid);
      if (targetCs) targetCs.open = false;
    }
    const isActiveTarget = !chatId || !wb.activeChatId || targetCid === wb.activeChatId;
    if (!isActiveTarget) return;

    if (typeof wb.dragCleanup === "function") {
      wb.dragCleanup();
    }
    wb.overviewMenuOpen = false;
    if (targetCid) {
      closeSlotDropdowns(targetCid, { syncBounds: false });
      pauseRemoteStagesForChat(targetCid, { closeAfterMs: 15000 });
      resetInspectModeForChat(targetCid);
      hideNativeBrowserImmediately(targetCid, { force: true });
    } else {
      hideNativeBrowserImmediately("", { force: true });
    }
    syncHostLayout();
    updateTopbarWorkbenchButton();
    const chat = getChatById(targetCid);
    const host = document.querySelector("#primaryPane [data-wb-overview-host]");
    renderOverviewInto(chat, host, { force: true });
  }

  // Backward-compatible alias (hiding preserves the chat's slot DOM rather than destroying it)
  const closeWorkbench = hideWorkbench;

  function closeTab(chatId, tabId, { fromServer = false } = {}) {
    const cs = wb.chatStates.get(chatId);
    if (!cs) return;
    const idx = cs.tabs.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    const closedTab = cs.tabs[idx];
    const wasActive = cs.activeTabId === tabId;
    const closingBt = closedTab?.kind === "browser" ? cs.browserTabs.get(tabId) || null : null;
    const closingBgTabId = String(closingBt?.boundBgTabId || "").trim();
    if (wasActive) {
      closeSlotDropdowns(chatId, { syncBounds: false });
    }
    cs.tabs.splice(idx, 1);

    const slot = getChatSlot(chatId);
    if (closedTab?.kind === "members") window.WorkbenchRoleChatView?.destroy?.(slot?.nonBrowserStageEl);
    if (closedTab?.kind === "browser") {
      if (wasActive || closingBt?.inspectMode) {
        resetInspectModeForChat(chatId, tabId);
      }
      if (closingBt) {
        clearBrowserTabFreezeFrame(closingBt, { resetReason: true });
      }
      cs.browserTabs.delete(tabId);
      wb.nativeCurrentUrlByChat.delete(nativeUrlKey(chatId, tabId));
      if (closingBgTabId && !fromServer) {
        const shared = cs.browserShared;
        clearBgTabUnread(cs, closingBgTabId);
        if (shared?.bgTabs instanceof Map) {
          shared.bgTabs.delete(closingBgTabId);
          if (shared.activeBgTabId === closingBgTabId) {
            let nextBg = null;
            for (const rec of shared.bgTabs.values()) {
              if (!nextBg || (rec.updatedAt || 0) >= (nextBg.updatedAt || 0)) nextBg = rec;
            }
            shared.activeBgTabId = nextBg ? nextBg.tabId : "";
          }
          syncSharedBgMirror(cs);
        }
        refreshBackgroundNoticeUi(chatId);
        if (isNativeBrowser()) {
          postNative({ action: "closeBackgroundTab", chatId, tabId, bgTabId: closingBgTabId }, chatId);
        } else {
          destroyBgIframe(chatId, closingBgTabId);
        }
        if (B?.api) {
          B.api(
            `/api/chats/${encodeURIComponent(chatId)}/browser/tabs/${encodeURIComponent(closingBgTabId)}?skipDispatch=1`,
            {
              method: "DELETE",
            },
          ).catch(() => {});
        }
      } else if (!closingBgTabId && !fromServer) {
        markForegroundTabClosed(cs, tabId);
        if (B?.api) {
          B.api(
            `/api/chats/${encodeURIComponent(chatId)}/browser/tabs/${encodeURIComponent(tabId)}?target=foreground`,
            {
              method: "DELETE",
            },
          ).catch(() => {});
        }
      }
      if (isNativeBrowser()) {
        postNative({ action: "closeBrowserTab", tabId }, chatId);
      }
      if (cs.activeBrowserTabId === tabId) {
        const remainingBrowsers = getBrowserTabs(cs);
        cs.activeBrowserTabId = remainingBrowsers.length ? remainingBrowsers[remainingBrowsers.length - 1].id : "";
      }
      if (cs.browserTabs.size === 0) {
        cs.pendingBrowserTab = createBrowserTabState(cs, "");
      }
    }

    if (!cs.tabs.length) {
      cs.activeTabId = "";
      cs.open = false;
      if (cs.browserShared) {
        cs.browserShared.bgTabFollowPaused = false;
      }
      destroyChatSlot(chatId);
      const isActiveTarget = !wb.activeChatId || chatId === wb.activeChatId;
      if (isActiveTarget) {
        if (typeof wb.dragCleanup === "function") {
          wb.dragCleanup();
        }
        wb.overviewMenuOpen = false;
        resetInspectModeForChat(chatId);
        hideNativeBrowserImmediately(chatId, { force: true });
        syncHostLayout();
        updateTopbarWorkbenchButton();
        const chat = getChatById(chatId);
        const host = document.querySelector("#primaryPane [data-wb-overview-host]");
        renderOverviewInto(chat, host, { force: true });
      }
      return;
    }

    if (closedTab?.kind === "browser") {
      if (slot) {
        destroyBrowserTabPane(slot, tabId);
        if (wasActive) slot.bodyRenderKey = "";
      }
    } else if (closedTab?.kind === "terminal") {
      if (slot) {
        unmountTerminalHostForSlot(slot);
        if (wasActive) {
          slot.nonBrowserRenderKey = "";
          slot.bodyRenderKey = "";
        }
      }
    } else if (wasActive && slot) {
      slot.nonBrowserRenderKey = "";
      slot.bodyRenderKey = "";
    }

    if (wasActive) {
      const next = cs.tabs[Math.min(idx, cs.tabs.length - 1)];
      cs.activeTabId = next.id;
      if (next.kind === "browser") {
        cs.activeBrowserTabId = next.id;
      } else if (closedTab?.kind === "browser" && isVisibleWorkbenchForChat(chatId)) {
        hideNativeBrowserImmediately(chatId, { force: true });
      }
    }
    if (isVisibleWorkbenchForChat(chatId)) {
      renderWorkbenchShell({ forceBody: false });
      if (wasActive) {
        triggerTabDataLoad(chatId, cs.tabs.find((t) => t.id === cs.activeTabId));
      }
    } else if (slot) {
      renderTabBar(chatId);
      if (wasActive && closedTab?.kind !== "browser") {
        slot.nonBrowserRenderKey = "";
        slot.bodyRenderKey = "";
      }
    }
  }

  function normalizeStandardTabTitle(kind, rawTitle) {
    const t = String(rawTitle || "").trim();
    if (!t) return defaultTabTitle({ kind });
    if (kind === "review" && /^review$/i.test(t)) return "变更评审";
    if (kind === "files" && /^(files|open file)$/i.test(t)) return "文件";
    if (kind === "browser" && /^browser$/i.test(t)) return "浏览器";
    if (kind === "terminal" && /^terminal$/i.test(t)) return "终端";
    if (kind === "launcher" && /^new tab$/i.test(t)) return "新标签页";
    return t;
  }

  function defaultTabTitle(spec) {
    if (spec.kind === "review") return "变更评审";
    if (spec.kind === "files") return "文件";
    if (spec.kind === "browser") return "浏览器";
    if (spec.kind === "terminal") return "终端";
    if (spec.kind === "resources") return "资源中心";
    if (spec.kind === "members") return "群成员";
    if (spec.kind === "file" && spec.path) return pathBaseName(spec.path) || "文件";
    return "新标签页";
  }

  function shortUrlTitle(url) {
    try {
      const u = new URL(url);
      return u.port ? `${u.hostname}:${u.port}` : u.hostname;
    } catch {
      return String(url || "浏览器").slice(0, 24);
    }
  }

  function tabIconSvg(kind, isDir = false) {
    if (isDir) return WB_SVG.folder;
    switch (kind) {
      case "review": return WB_SVG.review;
      case "files":
      case "file": return WB_SVG.files;
      case "browser": return WB_SVG.browser;
      case "terminal": return WB_SVG.terminal;
      case "resources":
      case "resource": return WB_SVG.resources;
      case "members": return WB_SVG.members;
      default: return WB_SVG.search;
    }
  }

  function syncHostLayout() {
    const ws = document.getElementById("workspaceMain");
    const pane = document.getElementById("workbenchPane");
    if (!ws || !pane) return;

    const activeView = B?.state?.activeView;
    const eligible = activeView?.kind === "chat" && Boolean(activeView.id) && !B?.state?.splitView;
    const activeCid = eligible ? activeView.id : "";
    const visible = Boolean(eligible && isChatWorkbenchOpen(activeCid));

    if (!visible) {
      // Snapshot same-origin iframe scroll BEFORE removing workbench-active (grid relayout) or applying display:none
      syncActiveChatSlotVisibility("");
      ws.classList.remove("workbench-active");
      pane.classList.add("hidden");
      ws.style.setProperty("--wb-width", `${clampWidth(wb.width)}px`);
    } else {
      ws.style.setProperty("--wb-width", `${clampWidth(wb.width)}px`);
      ws.classList.add("workbench-active");
      syncActiveChatSlotVisibility(activeCid);
      pane.classList.remove("hidden");
    }

    if (typeof window !== "undefined") window.WorkbenchLockedUse?.syncTopBannerOffsets?.();

    const chat = eligible ? getChatById(activeCid) : null;
    const ovHost = document.querySelector("#primaryPane [data-wb-overview-host]");
    if (ovHost) {
      renderOverviewInto(chat, ovHost, { force: true });
    }

    if (!visible) {
      hideNativeBrowserImmediately(activeCid || wb.activeChatId);
    } else {
      scheduleNativeBrowserBoundsSync({ force: true, defer: true });
    }
  }

  function updateTopbarWorkbenchButton() {
    const activeView = B?.state?.activeView;
    const eligible = activeView?.kind === "chat" && Boolean(activeView.id) && !B?.state?.splitView;
    const activeCid = eligible ? activeView.id : "", openNow = Boolean(eligible && isChatWorkbenchOpen(activeCid));
    const resCount = activeCid ? getPrimaryResourceCount(activeCid) : 0;
    document.querySelectorAll("[data-toggle-workbench]").forEach((btn) => {
      btn.classList.toggle("active", openNow);
      if (!eligible || btn.closest?.(".pane-slot")?.id === "secondaryPane") return;
      btn.setAttribute?.("aria-label", `工作台${resCount ? ` (${resCount})` : ""}`);
      let badge = btn.querySelector?.(".tb-wb-badge");
      if (resCount > 0) {
        if (!badge && typeof document.createElement === "function") { badge = document.createElement("span"); badge.className = "tb-wb-badge"; btn.appendChild?.(badge); }
        if (badge) badge.textContent = String(resCount);
      } else badge?.remove?.();
    });
    document.querySelectorAll("[data-toggle-members]").forEach((btn) => {
      const cs = activeCid ? wb.chatStates.get(activeCid) : null, activeTab = cs?.tabs?.find((t) => t.id === cs.activeTabId);
      btn.classList.toggle("active", Boolean(openNow && activeTab?.kind === "members"));
    });
  }

  function isViewingRoleMessages(chatId, memberId = "") {
    if (!chatId || B?.state?.splitView) return false;
    const activeView = B?.state?.activeView;
    if (!activeView || activeView.kind !== "chat" || activeView.id !== chatId) return false;
    if (!isChatWorkbenchOpen(chatId)) return false;
    const cs = wb.chatStates.get(chatId);
    if (!cs) return false;
    const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
    if (!activeTab || activeTab.kind !== "members") return false;
    if ((cs.membersView || "messages") !== "messages") return false;
    if (!memberId) return true;
    return !cs.membersRoleFilter || cs.membersRoleFilter === memberId;
  }

  function isViewingSingleRole(chatId, memberId) {
    const mid = String(memberId || "").trim();
    if (!chatId || !mid || !isViewingRoleMessages(chatId, mid)) return false;
    const cs = wb.chatStates.get(chatId);
    return Boolean(cs && cs.membersRoleFilter === mid);
  }

  function flushRoleStream(chatId, memberId, { patchProse = true } = {}) {
    if (!isViewingSingleRole(chatId, memberId)) return false;
    const cs = wb.chatStates.get(chatId), chat = getChatById(chatId);
    const member = chat?.members?.find((m) => m && m.id === memberId) || null;
    const stageEl = getChatSlot(chatId)?.nonBrowserStageEl;
    if (!cs || !chat || !member || !stageEl) return false;
    const view = window.WorkbenchRoleChatView;
    if (view?.flushSingleRoleLive?.(stageEl, chat, member, B, { patchProse })) {
      const liveSigs = cs.roleMsgMeta?.liveSigs;
      if (liveSigs instanceof Map && view.computeLiveSig) liveSigs.set(member.id, view.computeLiveSig(chat, member, B));
      return true;
    }
    patchRoleMessagesView(chat, cs, stageEl);
    return true;
  }

  function openRoleMessages(chatId, memberId = "", { messageId = "" } = {}) {
    const cid = chatId || getCurrentActiveChatId();
    if (!cid) return;
    const cs = getOrCreateChatState(cid);
    const chat = getChatById(cid);
    const cleanMid = String(memberId || "").trim();
    const targetMember = cleanMid && chat ? (chat.members || []).find((m) => m && m.id === cleanMid) : null;
    const resolvedMid = targetMember && targetMember.role === "moderator" ? "" : cleanMid;
    cs.membersView = "messages";
    cs.membersRoleFilter = resolvedMid;
    if (resolvedMid) cs.membersQuickTargetId = resolvedMid;
    if (messageId) cs.roleMsgPendingHighlightId = String(messageId).trim();
    cs.roleMsgWasAtBottom = true;
    openWorkbenchTab(cid, { kind: "members", title: "群成员" });
    B?.clearRoleUnread?.(cid, resolvedMid || "");
    B?.syncAllTopbarMembersPillsForChat?.(cid);
    const slot = getChatSlot(cid);
    const stageEl = slot?.nonBrowserStageEl;
    if (chat && stageEl && isVisibleWorkbenchForChat(cid)) {
      const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
      if (activeTab?.kind === "members") {
        if (stageEl.querySelector("[data-wb-role-msg-view]")) {
          patchRoleMessagesView(chat, cs, stageEl, { forceScrollBottom: !messageId });
        } else {
          renderMembersBody(chat, cs, stageEl);
        }
      }
    }
  }

  function ensureWorkbenchScaffold() {
    const pane = typeof document !== "undefined" ? document.getElementById("workbenchPane") : null;
    if (!pane) return null;
    let resizer = null;
    for (const child of pane.children || []) {
      if (child?.hasAttribute?.("data-wb-resizer")) {
        resizer = child;
        break;
      }
    }
    if (!resizer) {
      resizer = document.createElement("div");
      resizer.classList.add("wb-resizer");
      resizer.setAttribute("data-wb-resizer", "");
      resizer.title = "拖拽调整右侧工作台宽度（双击恢复默认宽度）";
      resizer.setAttribute("title", resizer.title);
      if (typeof pane.insertBefore === "function" && pane.firstChild) {
        pane.insertBefore(resizer, pane.firstChild);
      } else {
        pane.appendChild(resizer);
      }
    }
    bindResizer(resizer);
    return pane;
  }

  function createSlotActionBtn({ classes = ["icon-btn"], attrs = {}, title = "", ariaLabel = "", html = "", onClick = null }) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("type", "button");
    for (const c of classes) if (c) btn.classList.add(c);
    for (const [k, v] of Object.entries(attrs)) {
      btn.setAttribute(k, v);
    }
    if (title) {
      btn.title = title;
      btn.setAttribute("title", title);
    }
    if (ariaLabel) {
      btn.setAttribute("aria-label", ariaLabel);
    }
    btn.innerHTML = html;
    if (typeof onClick === "function") {
      btn.addEventListener("click", onClick);
    }
    return btn;
  }

  function ensureChatSlot(chatId) {
    const cid = String(chatId || "").trim();
    if (!cid) return null;
    const pane = ensureWorkbenchScaffold();
    if (!pane) return null;

    const existing = wb.chatSlots.get(cid);
    if (existing && existing.slotEl && existing.slotEl.parentNode === pane) {
      return existing;
    }
    if (existing) {
      wb.chatSlots.delete(cid);
    }

    const slotEl = document.createElement("div");
    slotEl.classList.add("wb-chat-slot");
    slotEl.setAttribute("data-wb-chat-slot", cid);
    if (!isVisibleWorkbenchForChat(cid)) {
      slotEl.classList.add("hidden");
    }

    // Compatibility with legacy single-pane test harnesses that pre-mount direct [data-wb-tabs]/[data-wb-body]
    // children inside #workbenchPane without chat slots (index.html starts empty).
    let adoptedTabsEl = null;
    let adoptedBodyEl = null;
    if (wb.chatSlots.size === 0) {
      for (const child of [...(pane.children || [])]) {
        if (!child || child.hasAttribute?.("data-wb-resizer") || child.hasAttribute?.("data-wb-chat-slot")) continue;
        if (!adoptedTabsEl && child.hasAttribute?.("data-wb-tabs")) adoptedTabsEl = child;
        else if (!adoptedBodyEl && child.hasAttribute?.("data-wb-body")) adoptedBodyEl = child;
      }
    }

    const tabbarEl = document.createElement("header");
    tabbarEl.classList.add("wb-tabbar");
    tabbarEl.setAttribute("data-wb-tabbar", "");
    tabbarEl.setAttribute("data-window-drag-region", "");

    const mobileBackBtn = createSlotActionBtn({
      classes: ["wb-mobile-back-btn"],
      attrs: { "data-wb-mobile-back": "" },
      title: "返回对话",
      ariaLabel: "返回对话",
      html: `${WB_SVG.back}<span>返回</span>`,
      onClick: () => hideWorkbench(cid),
    });

    const tabsEl = adoptedTabsEl || document.createElement("div");
    if (!adoptedTabsEl) {
      tabsEl.classList.add("wb-tabs-scroll");
      tabsEl.setAttribute("data-wb-tabs", "");
    } else if (tabsEl.parentNode === pane) {
      pane.removeChild(tabsEl);
    }
    tabsEl.setAttribute("data-window-drag-region", "");

    const actionsEl = document.createElement("div");
    actionsEl.classList.add("wb-tabbar-actions");

    const addBtn = createSlotActionBtn({
      classes: ["icon-btn", "wb-tabbar-add-btn"],
      attrs: { "data-wb-tabbar-add-btn": "", "data-wb-new-tab": "" },
      title: "新建标签页",
      ariaLabel: "新建标签页",
      html: WB_SVG.plus,
      onClick: (ev) => {
        ev?.stopPropagation?.();
        closeSlotDropdowns(cid, { syncBounds: false });
        clearOmniboxState(cid);
        openWorkbenchTab(cid, { kind: "launcher", title: "新标签页" }, { replaceLauncher: false });
        wb.chatSlots.get(cid)?.nonBrowserStageEl?.querySelector?.("[data-wb-omnibox]")?.focus?.();
      },
    });

    const hidePanelBtn = createSlotActionBtn({
      classes: ["icon-btn", "wb-hide-panel-btn"],
      attrs: { "data-wb-hide-panel": "", "data-wb-close-panel": "" },
      title: "隐藏工作区",
      ariaLabel: "隐藏工作区",
      html: WB_SVG.panelHide,
      onClick: () => hideWorkbench(cid),
    });

    actionsEl.appendChild(addBtn);
    actionsEl.appendChild(hidePanelBtn);

    tabbarEl.appendChild(mobileBackBtn);
    tabbarEl.appendChild(tabsEl);
    tabbarEl.appendChild(actionsEl);

    const bodyEl = adoptedBodyEl || document.createElement("div");
    if (!adoptedBodyEl) {
      bodyEl.classList.add("wb-body");
      bodyEl.setAttribute("data-wb-body", "");
    } else if (bodyEl.parentNode === pane) {
      pane.removeChild(bodyEl);
    }

    const legacyAdoptedBrowserNodes =
      adoptedBodyEl && adoptedBodyEl.children && adoptedBodyEl.children.length > 0
        ? [...adoptedBodyEl.children]
        : null;

    const nonBrowserStageEl = document.createElement("div");
    nonBrowserStageEl.classList.add("wb-non-browser-stage");
    nonBrowserStageEl.setAttribute("data-wb-non-browser-stage", "");

    const browserPanesHostEl = document.createElement("div");
    browserPanesHostEl.classList.add("wb-browser-panes-host", "hidden");
    browserPanesHostEl.setAttribute("data-wb-browser-panes-host", "");

    bodyEl.appendChild(nonBrowserStageEl);
    bodyEl.appendChild(browserPanesHostEl);

    slotEl.appendChild(tabbarEl);
    slotEl.appendChild(bodyEl);
    pane.appendChild(slotEl);

    const entry = {
      chatId: cid,
      slotEl,
      tabbarEl,
      tabsEl,
      bodyEl,
      nonBrowserStageEl,
      browserPanesHostEl,
      browserPanes: new Map(),
      nonBrowserRenderKey: "",
      bodyRenderKey: "",
      lastBrowserViewportMode: "",
      mountedTerminalHost: null,
      browserResizeObserver: null,
      savedIframeScroll: null,
      legacyAdoptedBrowserNodes,
    };
    wb.chatSlots.set(cid, entry);
    return entry;
  }

  function bindResizer(handle) {
    if (!handle || handle.dataset.bound) return;
    handle.dataset.bound = "1";

    handle.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || ev.isPrimary === false) return;
      if (typeof wb.dragCleanup === "function") {
        wb.dragCleanup();
      }
      ev.preventDefault();
      ev.stopPropagation();

      const pane = document.getElementById("workbenchPane");
      const renderedW = pane ? pane.getBoundingClientRect().width : 0;
      const startW = renderedW > 0 ? renderedW : wb.width;
      const startX = ev.clientX;
      const pointerId = ev.pointerId;

      handle.classList.add("dragging");
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      document.body.style.webkitUserSelect = "none";

      // Prevent web iframes and native WKWebView from stealing drag events
      wb.isDraggingLayout = true;
      const iframes = Array.from(queryChatSlotAll(wb.activeChatId, "iframe"));
      iframes.forEach((f) => {
        f.style.pointerEvents = "none";
      });
      syncWebBgIframeBounds();
      postNative({ action: "setResizing", resizing: true });

      try {
        if (typeof handle.setPointerCapture === "function") {
          handle.setPointerCapture(pointerId);
        }
      } catch {}

      let active = true;
      let moved = false;
      let rafId = 0;
      let pendingWidth = null;

      const commitWidth = (targetW) => {
        applyWorkbenchWidth(targetW, { persist: false, forceNative: false });
      };

      const onMove = (me) => {
        if (!active) return;
        if (typeof me.pointerId === "number" && me.pointerId !== pointerId) return;
        const delta = startX - me.clientX;
        if (!moved && Math.abs(delta) > 0) moved = true;
        pendingWidth = startW + delta;
        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            if (!active || pendingWidth === null) return;
            const nextW = pendingWidth;
            pendingWidth = null;
            commitWidth(nextW);
          });
        }
      };

      const finishDrag = () => {
        if (!active) return;
        active = false;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (pendingWidth !== null) {
          const finalW = pendingWidth;
          pendingWidth = null;
          commitWidth(finalW);
        }

        try {
          if (typeof handle.hasPointerCapture === "function" && handle.hasPointerCapture(pointerId)) {
            handle.releasePointerCapture(pointerId);
          }
        } catch {}

        handle.classList.remove("dragging");
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        document.body.style.webkitUserSelect = "";
        iframes.forEach((f) => {
          f.style.pointerEvents = "";
        });
        Array.from(queryChatSlotAll(wb.activeChatId, "iframe")).forEach((f) => {
          if (f.style.pointerEvents === "none") f.style.pointerEvents = "";
        });

        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        window.removeEventListener("blur", onBlur);
        handle.removeEventListener("lostpointercapture", onLostCapture);
        if (wb.dragCleanup === finishDrag) {
          wb.dragCleanup = null;
        }

        wb.isDraggingLayout = false;
        postNative({ action: "setResizing", resizing: false });
        if (moved) {
          saveLS(LS_WB_WIDTH, wb.width);
        }
        syncNativeBrowserBounds({ force: true });
        fitTerminalForSlot(getChatSlot(wb.activeChatId));
      };

      const onEnd = (ue) => {
        if (typeof ue.pointerId === "number" && ue.pointerId !== pointerId) return;
        finishDrag();
      };

      const onLostCapture = (le) => {
        if (typeof le.pointerId === "number" && le.pointerId !== pointerId) return;
        finishDrag();
      };

      const onBlur = () => {
        finishDrag();
      };

      wb.dragCleanup = finishDrag;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
      window.addEventListener("blur", onBlur);
      handle.addEventListener("lostpointercapture", onLostCapture);
    });

    handle.addEventListener("dblclick", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof wb.dragCleanup === "function") {
        wb.dragCleanup();
      }
      applyWorkbenchWidth(DEFAULT_WB_WIDTH, { persist: true, forceNative: true });
      fitTerminalForSlot(getChatSlot(wb.activeChatId));
    });
  }

  function activateWorkbenchTabById(chatId, tid) {
    const cid = String(chatId || "").trim();
    const cleanId = String(tid || "").trim();
    if (!cid || !cleanId) return;
    const cs = wb.chatStates.get(cid);
    if (!cs || cs.activeTabId === cleanId) return;
    const targetTab = cs.tabs.find((t) => t && t.id === cleanId);
    if (!targetTab) return;
    const prevTid = cs.activeTabId;
    closeSlotDropdowns(cid, { syncBounds: false });
    onLeavingActiveTab(cid, cs, prevTid, cleanId);
    cs.activeTabId = cleanId;
    if (targetTab.kind === "browser") {
      cs.activeBrowserTabId = cleanId;
    }
    const shared = cs.browserShared;
    if (shared) {
      const targetBt = targetTab.kind === "browser" ? cs.browserTabs?.get(cleanId) || null : null;
      if (targetBt?.boundBgTabId) {
        clearBgTabUnread(cs, targetBt.boundBgTabId);
      }
      const activeBgId = String(shared.activeBgTabId || "").trim();
      const hasBgContext = Boolean(
        activeBgId || (shared.bgTabs instanceof Map && shared.bgTabs.size > 0) || shared.bgBusy,
      );
      if (hasBgContext) {
        const targetIsActiveBg = Boolean(
          activeBgId &&
            targetBt &&
            targetBt.boundBgTabId === activeBgId &&
            isViewingBackground(targetBt.view),
        );
        const targetIsBlankBrowser = Boolean(targetTab.kind === "browser" && isBlankBrowserTab(cs, targetTab));
        if (targetIsActiveBg || targetIsBlankBrowser) {
          shared.bgTabFollowPaused = false;
        } else {
          shared.bgTabFollowPaused = true;
        }
      }
    }
    renderWorkbenchShell({ forceBody: false });
    refreshBackgroundNoticeUi(cid);
    triggerTabDataLoad(cid, targetTab);
  }

  function renderTabBar(chatId, { scrollTabId = "" } = {}) {
    const slot = ensureChatSlot(chatId);
    if (!slot) return;
    const cs = getOrCreateChatState(chatId);
    const tabsEl = slot.tabsEl || slot.slotEl?.querySelector?.("[data-wb-tabs]");
    if (!tabsEl) return;

    const bindTabNodeFallbackListeners = (el) => {
      if (!el || el._wbTabNodeBound) return;
      el._wbTabNodeBound = true;
      el.addEventListener("click", (ev) => {
        if (ev?._wbTabClickHandled) return;
        if (ev?.target?.closest?.("[data-wb-close-tab]")) return;
        if (ev && typeof ev === "object") ev._wbTabClickHandled = true;
        activateWorkbenchTabById(tabsEl._wbDelegatedChatId || chatId, el.getAttribute("data-wb-tab"));
      });
      const closeBtn = el.querySelector?.("[data-wb-close-tab]");
      if (closeBtn && !closeBtn._wbCloseBtnBound) {
        closeBtn._wbCloseBtnBound = true;
        closeBtn.addEventListener("click", (ev) => {
          if (ev?._wbTabClickHandled) return;
          if (ev && typeof ev === "object") ev._wbTabClickHandled = true;
          ev?.stopPropagation?.();
          closeTab(tabsEl._wbDelegatedChatId || chatId, closeBtn.getAttribute("data-wb-close-tab"));
        });
      }
    };

    const patchTabEl = (el, t) => {
      if (!el || !t) return;
      const active = t.id === cs.activeTabId;
      const displayTitle = normalizeStandardTabTitle(t.kind, t.title);
      const bt = t.kind === "browser" ? cs.browserTabs?.get(t.id) || null : null;
      const boundBgId = String(bt?.boundBgTabId || "").trim();
      const bgRec = boundBgId ? cs.browserShared?.bgTabs?.get(boundBgId) || null : null;
      const isBgBusy = Boolean(bgRec?.busy);
      const isBgUnread = Boolean(boundBgId && !active && cs.browserShared?.unreadBgTabIds?.has(boundBgId));

      el.classList?.toggle?.("active", active);
      el.classList?.toggle?.("has-bg-unread", isBgUnread);
      el.setAttribute?.("aria-selected", String(active));
      el.setAttribute?.("title", t.path || t.url || displayTitle);
      el.setAttribute?.("data-wb-tab-kind", t.kind);
      if (boundBgId) el.setAttribute?.("data-wb-bg-tab", boundBgId);
      else el.removeAttribute?.("data-wb-bg-tab");
      if (isBgUnread) el.setAttribute?.("data-wb-bg-unread", "true");
      else el.removeAttribute?.("data-wb-bg-unread");

      const titleEl = el.querySelector?.(".wb-tab-title");
      if (titleEl && titleEl.textContent !== displayTitle) {
        titleEl.textContent = displayTitle;
      }

      const isDir = isDirectoryTab(chatId, cs, t);
      const dirAttr = isDir ? "1" : "0";
      if (el.getAttribute?.("data-wb-tab-dir") !== dirAttr) {
        el.setAttribute?.("data-wb-tab-dir", dirAttr);
        const iconEl = el.querySelector?.(".wb-tab-icon");
        if (iconEl) iconEl.innerHTML = tabIconSvg(t.kind, isDir);
      }

      const existingDot = el.querySelector?.(".wb-tab-bg-dot");
      if (isBgBusy && !existingDot) {
        if (typeof document?.createElement === "function") {
          const dot = document.createElement("span");
          dot.classList?.add?.("wb-tab-bg-dot");
          dot.setAttribute?.("aria-hidden", "true");
          const unreadDotRef = el.querySelector?.(".wb-tab-unread-dot") || titleEl;
          if (unreadDotRef && typeof el.insertBefore === "function") {
            el.insertBefore(dot, unreadDotRef);
          } else if (typeof el.appendChild === "function") {
            el.appendChild(dot);
          }
        }
      } else if (!isBgBusy && existingDot) {
        if (typeof existingDot.remove === "function") existingDot.remove();
        else if (existingDot.parentNode && typeof existingDot.parentNode.removeChild === "function") {
          existingDot.parentNode.removeChild(existingDot);
        }
      }

      const existingUnreadDot = el.querySelector?.(".wb-tab-unread-dot");
      if (isBgUnread && !existingUnreadDot) {
        if (typeof document?.createElement === "function") {
          const uDot = document.createElement("span");
          uDot.classList?.add?.("wb-tab-unread-dot");
          uDot.setAttribute?.("data-wb-tab-unread-dot", "");
          uDot.setAttribute?.("aria-hidden", "true");
          if (titleEl && typeof el.insertBefore === "function") {
            el.insertBefore(uDot, titleEl);
          } else if (typeof el.appendChild === "function") {
            el.appendChild(uDot);
          }
        }
      } else if (!isBgUnread && existingUnreadDot) {
        if (typeof existingUnreadDot.remove === "function") existingUnreadDot.remove();
        else if (existingUnreadDot.parentNode && typeof existingUnreadDot.parentNode.removeChild === "function") {
          existingUnreadDot.parentNode.removeChild(existingUnreadDot);
        }
      }
    };

    const createTabBarNode = (t) => {
      const el = document.createElement("div");
      const active = t.id === cs.activeTabId;
      const displayTitle = normalizeStandardTabTitle(t.kind, t.title);
      const bt = t.kind === "browser" ? cs.browserTabs?.get(t.id) || null : null;
      const boundBgId = String(bt?.boundBgTabId || "").trim();
      const bgRec = boundBgId ? cs.browserShared?.bgTabs?.get(boundBgId) || null : null;
      const isBgUnread = Boolean(boundBgId && !active && cs.browserShared?.unreadBgTabIds?.has(boundBgId));

      el.classList?.add?.("wb-tab");
      if (active) el.classList?.add?.("active");
      if (isBgUnread) el.classList?.add?.("has-bg-unread");
      el.setAttribute("data-wb-tab", t.id);
      el.setAttribute("data-wb-tab-kind", t.kind);
      if (boundBgId) el.setAttribute("data-wb-bg-tab", boundBgId);
      if (isBgUnread) el.setAttribute("data-wb-bg-unread", "true");
      el.setAttribute("role", "tab");
      el.setAttribute("aria-selected", String(active));
      el.setAttribute("title", t.path || t.url || displayTitle);

      const iconSpan = document.createElement("span");
      iconSpan.classList?.add?.("wb-tab-icon");
      iconSpan.innerHTML = tabIconSvg(t.kind, isDirectoryTab(chatId, cs, t));
      el.appendChild(iconSpan);

      if (bgRec?.busy) {
        const dot = document.createElement("span");
        dot.classList?.add?.("wb-tab-bg-dot");
        dot.setAttribute("aria-hidden", "true");
        el.appendChild(dot);
      }

      if (isBgUnread) {
        const uDot = document.createElement("span");
        uDot.classList?.add?.("wb-tab-unread-dot");
        uDot.setAttribute("data-wb-tab-unread-dot", "");
        uDot.setAttribute("aria-hidden", "true");
        el.appendChild(uDot);
      }

      const titleSpan = document.createElement("span");
      titleSpan.classList?.add?.("wb-tab-title");
      titleSpan.textContent = displayTitle;
      el.appendChild(titleSpan);

      const closeBtn = document.createElement("button");
      closeBtn.setAttribute("type", "button");
      closeBtn.classList?.add?.("wb-tab-close");
      closeBtn.setAttribute("data-wb-close-tab", t.id);
      closeBtn.setAttribute("title", "关闭标签");
      closeBtn.setAttribute("aria-label", "关闭标签");
      closeBtn.innerHTML = WB_SVG.close;
      el.appendChild(closeBtn);

      bindTabNodeFallbackListeners(el);
      return el;
    };

    const renderFullTabBarHtml = () => {
      tabsEl.innerHTML = cs.tabs
        .map((t) => {
          const active = t.id === cs.activeTabId;
          const displayTitle = normalizeStandardTabTitle(t.kind, t.title);
          const bt = t.kind === "browser" ? cs.browserTabs?.get(t.id) || null : null;
          const boundBgId = String(bt?.boundBgTabId || "").trim();
          const bgRec = boundBgId ? cs.browserShared?.bgTabs?.get(boundBgId) || null : null;
          const isBgUnread = Boolean(boundBgId && !active && cs.browserShared?.unreadBgTabIds?.has(boundBgId));
          const bgBusyDot = bgRec?.busy ? '<span class="wb-tab-bg-dot" aria-hidden="true"></span>' : "";
          const bgUnreadDot = isBgUnread ? '<span class="wb-tab-unread-dot" data-wb-tab-unread-dot aria-hidden="true"></span>' : "";
          return `<div class="wb-tab ${active ? "active" : ""}${isBgUnread ? " has-bg-unread" : ""}" data-wb-tab="${esc(t.id)}" data-wb-tab-kind="${esc(t.kind)}"${boundBgId ? ` data-wb-bg-tab="${esc(boundBgId)}"` : ""}${isBgUnread ? ' data-wb-bg-unread="true"' : ""} role="tab" aria-selected="${active}" title="${esc(t.path || t.url || displayTitle)}"><span class="wb-tab-icon">${tabIconSvg(t.kind, isDirectoryTab(chatId, cs, t))}</span>${bgBusyDot}${bgUnreadDot}<span class="wb-tab-title">${esc(displayTitle)}</span><button type="button" class="wb-tab-close" data-wb-close-tab="${esc(t.id)}" title="关闭标签" aria-label="关闭标签">${WB_SVG.close}</button></div>`;
        })
        .join("");
      const renderedEls = [...(tabsEl.querySelectorAll?.("[data-wb-tab]") || [])];
      for (let i = 0; i < renderedEls.length; i++) {
        patchTabEl(renderedEls[i], cs.tabs[i]);
        bindTabNodeFallbackListeners(renderedEls[i]);
      }
    };

    // Bind one-time delegated click handler on tabsEl (never torn down across updates)
    tabsEl._wbDelegatedChatId = chatId;
    if (!tabsEl._wbTabBarDelegated) {
      tabsEl._wbTabBarDelegated = true;
      slot.tabsDelegatedEl = tabsEl;
      tabsEl.addEventListener("click", (ev) => {
        if (ev?._wbTabClickHandled) return;
        const activeCid = tabsEl._wbDelegatedChatId || chatId;
        const closeBtn = ev?.target?.closest?.("[data-wb-close-tab]");
        if (closeBtn) {
          if (ev && typeof ev === "object") ev._wbTabClickHandled = true;
          ev?.stopPropagation?.();
          closeTab(activeCid, closeBtn.getAttribute("data-wb-close-tab"));
          return;
        }
        const tabEl = ev?.target?.closest?.("[data-wb-tab]");
        if (tabEl) {
          if (ev && typeof ev === "object") ev._wbTabClickHandled = true;
          activateWorkbenchTabById(activeCid, tabEl.getAttribute("data-wb-tab"));
        }
      });
    }

    const prevActiveRenderedId = slot.lastRenderedActiveTabId || "";
    const nextIdSig = cs.tabs.map((t) => `${t.id}:${t.kind}`).join("|");
    const existingTabEls = [...(tabsEl.querySelectorAll?.("[data-wb-tab]") || [])];
    const sameOrderAndIds =
      slot.lastRenderedTabIdsSig === nextIdSig &&
      existingTabEls.length === cs.tabs.length &&
      existingTabEls.every((el, idx) => el.getAttribute?.("data-wb-tab") === cs.tabs[idx]?.id);

    if (sameOrderAndIds) {
      // Fast path: tab IDs unchanged -> patch all .wb-tab nodes in-place (zero innerHTML rewrite, zero lost clicks)
      for (let i = 0; i < cs.tabs.length; i++) {
        patchTabEl(existingTabEls[i], cs.tabs[i]);
      }
    } else if (
      existingTabEls.length > 0 &&
      cs.tabs.length > 0 &&
      typeof document?.createElement === "function" &&
      typeof tabsEl.appendChild === "function"
    ) {
      // Incremental path: keep surviving .wb-tab nodes alive in-place when tabs are appended/removed
      const existingById = new Map();
      for (const el of existingTabEls) {
        const id = el.getAttribute?.("data-wb-tab");
        if (id) existingById.set(id, el);
      }
      const nextIdSet = new Set(cs.tabs.map((t) => t.id));
      const survivingOldOrder = existingTabEls
        .map((el) => el.getAttribute?.("data-wb-tab"))
        .filter((id) => id && nextIdSet.has(id));
      const survivingNewOrder = cs.tabs
        .map((t) => t.id)
        .filter((id) => existingById.has(id));
      const canAppendOnly =
        survivingOldOrder.length === survivingNewOrder.length &&
        survivingOldOrder.every((id, idx) => id === survivingNewOrder[idx]) &&
        cs.tabs.slice(0, survivingNewOrder.length).every((t, idx) => t.id === survivingNewOrder[idx]);

      if (canAppendOnly || typeof tabsEl.insertBefore === "function") {
        for (const el of existingTabEls) {
          const id = el.getAttribute?.("data-wb-tab");
          const matchedTab = cs.tabs.find((t) => t.id === id);
          const sameKind = !el.getAttribute?.("data-wb-tab-kind") || el.getAttribute("data-wb-tab-kind") === matchedTab?.kind;
          if (!matchedTab || !sameKind) {
            existingById.delete(id);
            if (typeof el.remove === "function") el.remove();
            else if (el.parentNode && typeof el.parentNode.removeChild === "function") {
              el.parentNode.removeChild(el);
            }
          }
        }
        for (let i = 0; i < cs.tabs.length; i++) {
          const t = cs.tabs[i];
          let node = existingById.get(t.id);
          if (node) {
            patchTabEl(node, t);
            bindTabNodeFallbackListeners(node);
          } else {
            node = createTabBarNode(t);
          }
          const curAtPos = tabsEl.children?.[i] || null;
          if (curAtPos !== node) {
            if (curAtPos && typeof tabsEl.insertBefore === "function") {
              tabsEl.insertBefore(node, curAtPos);
            } else {
              tabsEl.appendChild(node);
            }
          }
        }
        slot.lastRenderedTabIdsSig = nextIdSig;
      } else {
        // Fallback for minimal mock DOM without insertBefore on mid-list splice
        renderFullTabBarHtml();
        slot.lastRenderedTabIdsSig = nextIdSig;
      }
    } else {
      // Initial mount or empty state
      renderFullTabBarHtml();
      slot.lastRenderedTabIdsSig = nextIdSig;
    }

    slot.lastRenderedActiveTabId = cs.activeTabId || "";
    const scrollTargetId =
      cs.activeTabId && cs.activeTabId !== prevActiveRenderedId
        ? cs.activeTabId
        : scrollTabId && isVisibleWorkbenchForChat(chatId)
          ? String(scrollTabId)
          : "";
    if (scrollTargetId) {
      const runScroll = () => {
        const escapedId =
          typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(scrollTargetId) : scrollTargetId;
        const targetEl =
          scrollTargetId === cs.activeTabId
            ? tabsEl.querySelector(".wb-tab.active")
            : tabsEl.querySelector(`[data-wb-tab="${escapedId}"]`);
        targetEl?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(runScroll);
      } else {
        runScroll();
      }
    }
  }

  function onBrowserPaneRevealed(chat, cs, slot, tab, paneEntry) {
    if (!chat || !cs || !slot || !tab || !paneEntry) return;
    const bt = ensureBrowserTabState(cs, tab.id);
    const b = bt.view;
    const displayedUrl = getDisplayedBrowserUrl(b);
    const viewingBg = isViewingBackground(b);
    const remoteNativeActive = isRemoteNativeStreamActive(bt);
    const wantMode = remoteNativeActive ? "remote-native" : displayedUrl ? "live" : "empty";
    if (paneEntry.viewportMode && paneEntry.viewportMode !== wantMode) {
      renderWorkbenchShell({ forceBody: true });
      return;
    }
    if (!isNativeBrowser() && remoteNativeActive) {
      const stageHost = queryBrowserPane(chat.id, tab.id, "[data-wb-remote-stage-host]");
      if (!stageHost) {
        renderWorkbenchShell({ forceBody: true });
        return;
      }
    } else if (!isNativeBrowser() && !viewingBg && b.url && !b.serversDrawerOpen) {
      const iframe = queryBrowserPane(chat.id, tab.id, "[data-wb-browser-iframe]");
      if (!iframe) {
        renderWorkbenchShell({ forceBody: true });
        return;
      }
      const curSrc = String(iframe.getAttribute?.("src") || "");
      const matched = matchPreviewServerForUrl(b.url, getChatPreviewServers(chat, cs));
      const wantPrefix = matched ? `${PREVIEW_PROXY_PREFIX}${encodeURIComponent(matched.id)}/` : "";
      const wantBrowserProxy = !wantPrefix && Boolean(buildBrowserProxyUrl(b.url));
      if ((wantPrefix && !curSrc.startsWith(wantPrefix)) || (wantBrowserProxy && !isProxiedBrowserSrc(curSrc))) {
        bt.navNonce++;
        renderWorkbenchShell({ forceBody: true });
        return;
      }
    }
    slot.lastBrowserViewportMode = paneEntry.viewportMode || wantMode;
    if (bt.boundBgTabId && viewingBg && clearBgTabUnread(cs, bt.boundBgTabId)) {
      renderTabBar(chat.id);
    }
    updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id, syncBounds: false });
    updateDevtoolsInPlace(chat.id, tab.id);
    updateBackgroundStatusIndicatorInPlace(chat.id, tab.id);
    updateAgentBusyIndicatorInPlace(chat.id, tab.id);
    refreshBackgroundNoticeUi(chat.id, tab.id);
    if (!viewingBg && !remoteNativeActive) {
      restoreForegroundIframeScrollForPane(slot, tab.id);
    }
    if (isNativeBrowser()) {
      if (!displayedUrl || b.serversDrawerOpen) {
        hideNativeBrowserImmediately(chat.id);
      } else {
        scheduleNativeBrowserBoundsSync({ force: true, defer: true });
      }
    } else if (remoteNativeActive) {
      mountOrUpdateRemoteStageForPane(chat, cs, tab, paneEntry, paneEntry.paneEl);
      syncWebBgIframeBounds(chat.id);
    } else {
      destroyRemoteStageForPane(paneEntry);
      syncWebBgIframeBounds(chat.id);
    }
  }

  function onSlotRevealed(chat, cs, slot) {
    if (!chat || !cs || !slot) return;
    const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
    if (!activeTab) return;
    if (activeTab.kind === "browser") {
      const paneEntry = slot.browserPanes?.get(activeTab.id) || null;
      if (paneEntry) {
        onBrowserPaneRevealed(chat, cs, slot, activeTab, paneEntry);
      } else {
        renderWorkbenchShell({ forceBody: true });
      }
    } else {
      hideNativeBrowserImmediately(chat.id);
      if (activeTab.kind === "terminal") {
        fitTerminalForSlot(slot);
      } else if (activeTab.kind === "members") {
        if ((cs.membersView || "messages") === "messages") {
          clearVisibleRoleUnread(chat, cs);
          if (slot.nonBrowserStageEl?.querySelector("[data-wb-role-msg-view]")) {
            patchRoleMessagesView(chat, cs, slot.nonBrowserStageEl);
          } else if (slot.nonBrowserStageEl) {
            renderMembersBody(chat, cs, slot.nonBrowserStageEl);
          }
        }
      }
    }
  }

  function renderWorkbenchShell({ forceBody = false } = {}) {
    if (!isWorkbenchVisibleForActiveView()) return { rendered: false, reused: false };
    const activeCid = getCurrentActiveChatId();
    if (!activeCid || wb.activeChatId !== activeCid) return { rendered: false, reused: false };
    const chat = getChatById(activeCid);
    if (!chat) {
      suspendWorkbench();
      return { rendered: false, reused: false };
    }
    const slot = ensureChatSlot(chat.id);
    if (!slot) return { rendered: false, reused: false };
    syncActiveChatSlotVisibility(chat.id);

    const cs = getOrCreateChatState(chat.id);
    const tab = ensureChatTabsNormalized(cs);
    if (!tab) return { rendered: false, reused: false };

    renderTabBar(chat.id);
    updateTopbarWorkbenchButton();

    const bodyEl = slot.bodyEl || slot.slotEl?.querySelector?.("[data-wb-body]");
    if (!bodyEl) return { rendered: false, reused: false };

    if (tab.kind === "browser") {
      cs.activeBrowserTabId = tab.id;
      const bt = ensureBrowserTabState(cs, tab.id);
      const b = bt.view;
      const remoteNativeActive = isRemoteNativeStreamActive(bt);
      const viewportMode = remoteNativeActive ? "remote-native" : getDisplayedBrowserUrl(b) ? "live" : "empty";
      const paneKey = [chat.id, tab.id, b.navNonce, viewportMode].join("|");

      unmountTerminalHostForSlot(slot);
      slot.nonBrowserStageEl?.classList?.add?.("hidden");
      slot.browserPanesHostEl?.classList?.remove?.("hidden");

      const paneEntry = ensureBrowserTabPane(slot, tab.id);
      if (!paneEntry) return { rendered: false, reused: false };

      for (const [otherId, otherEntry] of slot.browserPanes.entries()) {
        if (otherId !== tab.id) {
          pauseRemoteStageForPane(otherEntry, { closeAfterMs: 30000 });
          if (!otherEntry.paneEl?.classList?.contains?.("hidden")) {
            snapshotForegroundIframeScrollForPane(slot, otherId);
            otherEntry.paneEl?.querySelectorAll?.("[data-wb-url-dropdown]")?.forEach((m) => m.classList?.add?.("hidden"));
            otherEntry.paneEl?.querySelectorAll?.("[data-wb-browser-more-menu]")?.forEach((m) => m.classList?.add?.("hidden"));
            otherEntry.paneEl?.querySelectorAll?.("[data-wb-browser-more-btn]")?.forEach((b) => b.setAttribute?.("aria-expanded", "false"));
            otherEntry.paneEl?.querySelectorAll?.("[data-wb-softlock-menu]")?.forEach((m) => m.classList?.add?.("hidden"));
            otherEntry.paneEl?.querySelectorAll?.("[data-wb-softlock-btn]")?.forEach((b) => b.setAttribute?.("aria-expanded", "false"));
            otherEntry.paneEl?.classList?.add?.("hidden");
          }
        }
      }
      paneEntry.paneEl.classList.remove("hidden");
      slot.bodyRenderKey = paneKey;

      if (!forceBody && paneEntry.renderKey === paneKey && (paneEntry.paneEl.firstElementChild || paneEntry.paneEl.innerHTML)) {
        onBrowserPaneRevealed(chat, cs, slot, tab, paneEntry);
        return { rendered: false, reused: true };
      }

      paneEntry.renderKey = paneKey;
      paneEntry.savedIframeScroll = null;
      destroyRemoteStageForPane(paneEntry);
      teardownForegroundBrowserIframes(paneEntry.paneEl);
      renderBrowserBody(chat, cs, tab, paneEntry.paneEl, paneEntry);
      if (isNativeBrowser() && viewportMode !== "live") {
        hideNativeBrowserImmediately(chat.id);
      } else {
        scheduleNativeBrowserBoundsSync({ force: true, defer: true });
      }
      return { rendered: true, reused: false };
    }

    // Non-browser tab: hide persistent browser panes host WITHOUT destroying any open browser tab panes or iframes
    if (slot.browserPanesHostEl && !slot.browserPanesHostEl.classList?.contains?.("hidden")) {
      for (const [bid, bEntry] of slot.browserPanes?.entries() || []) {
        pauseRemoteStageForPane(bEntry, { closeAfterMs: 30000 });
        if (!bEntry.paneEl?.classList?.contains?.("hidden")) {
          snapshotForegroundIframeScrollForPane(slot, bid);
          bEntry.paneEl?.querySelectorAll?.("[data-wb-url-dropdown]")?.forEach((m) => m.classList?.add?.("hidden"));
          bEntry.paneEl?.querySelectorAll?.("[data-wb-browser-more-menu]")?.forEach((m) => m.classList?.add?.("hidden"));
          bEntry.paneEl?.querySelectorAll?.("[data-wb-browser-more-btn]")?.forEach((b) => b.setAttribute?.("aria-expanded", "false"));
          bEntry.paneEl?.querySelectorAll?.("[data-wb-softlock-menu]")?.forEach((m) => m.classList?.add?.("hidden"));
          bEntry.paneEl?.querySelectorAll?.("[data-wb-softlock-btn]")?.forEach((b) => b.setAttribute?.("aria-expanded", "false"));
        }
      }
      slot.browserPanesHostEl.classList.add("hidden");
    }
    slot.nonBrowserStageEl?.classList?.remove?.("hidden");
    resetInspectModeForChat(chat.id);
    hideNativeBrowserImmediately(chat.id);

    const stageKey = [
      chat.id,
      tab.id,
      tab.kind,
      tab.path || "",
      tab.resourceId || "",
      tab.kind === "resources" ? `${cs.addResourceOpen ? 1 : 0}` : "",
    ].join("|");
    slot.bodyRenderKey = stageKey;

    const stageEl = slot.nonBrowserStageEl || bodyEl;
    if (!forceBody && slot.nonBrowserRenderKey === stageKey && (stageEl.firstElementChild || stageEl.innerHTML)) {
      onSlotRevealed(chat, cs, slot);
      return { rendered: false, reused: true };
    }
    slot.nonBrowserRenderKey = stageKey;
    unmountTerminalHostForSlot(slot);

    if (tab.kind === "launcher") renderLauncherBody(chat, cs, stageEl);
    else if (tab.kind === "review") renderReviewBody(chat, cs, stageEl);
    else if (tab.kind === "files") renderFilesBody(chat, cs, stageEl);
    else if (tab.kind === "file") renderFilePreviewBody(chat, cs, tab, stageEl);
    else if (tab.kind === "resources") renderResourcesBody(chat, cs, stageEl);
    else if (tab.kind === "resource") renderResourceDetailBody(chat, cs, tab, stageEl);
    else if (tab.kind === "terminal") renderTerminalBody(chat, cs, stageEl);
    else if (tab.kind === "members") renderMembersBody(chat, cs, stageEl);

    return { rendered: true, reused: false };
  }

  // ==================== Data Fetchers ====================

  function computeWorkspacePathsSig(chat) {
    if (!chat) return "";
    const paths = new Set();
    if (chat.defaultCwd) paths.add(String(chat.defaultCwd).trim());
    if (chat.worktree?.worktreePath) paths.add(String(chat.worktree.worktreePath).trim());
    for (const m of chat.members || []) {
      const p = String(m.worktreePath || m.effectiveCwd || "").trim();
      if (p) paths.add(p);
    }
    return [...paths].sort().join("|");
  }

  async function ensureWorkspacesLoaded(chatId, { force = false } = {}) {
    const cs = getOrCreateChatState(chatId);
    if (cs.workspacesLoaded && !force) return cs.workspaces;
    try {
      const chat = getChatById(chatId);
      const res = await B.api(`/api/chats/${encodeURIComponent(chatId)}/workspaces`);
      cs.workspaces = Array.isArray(res.workspaces) ? res.workspaces : [];
      if (!cs.selectedCwd && (res.primaryCwd || cs.workspaces[0]?.path)) {
        cs.selectedCwd = res.primaryCwd || cs.workspaces[0].path;
      }
      cs.workspacesLoaded = true;
      cs.lastWorkspacePathsSig = computeWorkspacePathsSig(chat);
    } catch {
      cs.workspacesLoaded = true;
    }
    return cs.workspaces;
  }

  async function loadDiff(chatId, { force = false } = {}) {
    const cs = getOrCreateChatState(chatId);
    if (cs.diffLoading) return;
    if (cs.diffData && !force) return;
    await ensureWorkspacesLoaded(chatId);
    const chat = getChatById(chatId);
    const cwd = getPrimaryCwd(chat, cs);
    cs.diffLoading = true;
    cs.diffError = "";
    rerenderIfActive(chatId, "review");
    try {
      const qs = new URLSearchParams({ mode: cs.diffMode || "working" });
      if (cwd) qs.set("cwd", cwd);
      const res = await B.api(`/api/chats/${encodeURIComponent(chatId)}/diff?${qs.toString()}`);
      cs.diffData = res.diff || null;
      cs.diffSelection = null;
    } catch (err) {
      cs.diffError = err.message || "加载代码变更失败";
    } finally {
      cs.diffLoading = false;
      rerenderIfActive(chatId, "review");
      refreshOverviewIfCurrent(chatId);
    }
  }

  async function loadDirEntries(chatId, relPath = "", { force = false } = {}) {
    const cs = getOrCreateChatState(chatId);
    await ensureWorkspacesLoaded(chatId);
    const chat = getChatById(chatId);
    const cwd = getPrimaryCwd(chat, cs);
    const key = `${cwd}|${cs.filesShowHidden ? 1 : 0}|${relPath}`;
    if (!force && cs.filesDirCache.has(key)) return cs.filesDirCache.get(key);
    if (cs.filesLoadingDirs.has(key)) return null;
    cs.filesLoadingDirs.add(key);
    rerenderIfActive(chatId, "files");
    try {
      const qs = new URLSearchParams({
        path: relPath,
        showHidden: cs.filesShowHidden ? "1" : "0",
      });
      if (cwd) qs.set("cwd", cwd);
      const res = await B.api(`/api/chats/${encodeURIComponent(chatId)}/files/tree?${qs.toString()}`);
      const entries = res.tree?.entries || [];
      cs.filesDirCache.set(key, entries);
      return entries;
    } catch (err) {
      B.showToast(`读取目录失败: ${err.message}`, true);
      return [];
    } finally {
      cs.filesLoadingDirs.delete(key);
      rerenderIfActive(chatId, "files");
    }
  }

  const _FILE_CACHE_MAX_ITEMS = 25;
  const _FILE_CACHE_MAX_CHARS = 15 * 1024 * 1024;

  function pruneFileCache(cs, keepPath = "") {
    if (!cs?.fileCache) return;
    const protectedPaths = new Set();
    if (keepPath) protectedPaths.add(keepPath);
    for (const t of cs.tabs || []) {
      if (t?.kind === "file" && t.path) protectedPaths.add(t.path);
    }
    let totalChars = 0;
    for (const entry of cs.fileCache.values()) {
      totalChars += String(entry?.data?.content || "").length + String(entry?._highlightedHtml || "").length;
    }
    for (const [k, entry] of cs.fileCache.entries()) {
      if (cs.fileCache.size <= _FILE_CACHE_MAX_ITEMS && totalChars <= _FILE_CACHE_MAX_CHARS) break;
      if (protectedPaths.has(k) || entry?.loading) continue;
      totalChars -= String(entry?.data?.content || "").length + String(entry?._highlightedHtml || "").length;
      cs.fileCache.delete(k);
    }
  }

  async function loadFileContent(chatId, filePath, { force = false, showHidden, dirProbe = false } = {}) {
    const cs = getOrCreateChatState(chatId);
    const prev = cs.fileCache.get(filePath);
    const nextShowHidden = showHidden !== undefined ? Boolean(showHidden) : Boolean(prev?.dirShowHidden);
    const hiddenChanged = Boolean(prev && Boolean(prev.dirShowHidden) !== nextShowHidden);
    if (prev && !hiddenChanged && (prev.loading || (prev.data && !force))) {
      // Touch LRU order
      cs.fileCache.delete(filePath);
      cs.fileCache.set(filePath, prev);
      return prev;
    }
    const resetDirCache = force || hiddenChanged;
    const reqEntry = {
      loading: true,
      data: prev?.data || null,
      error: "",
      _dirProbed: Boolean(dirProbe),
      mdMode: prev?.mdMode || "rendered",
      htmlMode: prev?.htmlMode || "preview",
      svgMode: prev?.svgMode || "preview",
      svgZoom: prev?.svgZoom || 1,
      svgBg: prev?.svgBg || "checker",
      svgSource: prev?.svgSource ?? null,
      svgSourceLoading: false,
      dirShowHidden: nextShowHidden,
      dirFilter: prev?.dirFilter || "",
      dirExpandedDirs: resetDirCache || !(prev?.dirExpandedDirs instanceof Set) ? new Set() : prev.dirExpandedDirs,
      dirChildrenCache: resetDirCache || !(prev?.dirChildrenCache instanceof Map) ? new Map() : prev.dirChildrenCache,
      mdSelectionText: "",
      mdDraftOpen: false,
      mdDraftText: "",
      mdAnnotations: Array.isArray(prev?.mdAnnotations) ? prev.mdAnnotations : [],
      selAnchor: null,
      selStart: null,
      selEnd: null,
      _highlightedRaw: null,
      _highlightedLang: "",
      _highlightedHtml: "",
    };
    cs.fileCache.delete(filePath);
    cs.fileCache.set(filePath, reqEntry);
    rerenderIfActiveFile(chatId, filePath);
    try {
      const qs = `path=${encodeURIComponent(filePath)}${nextShowHidden ? "&showHidden=1" : ""}`;
      const res = await B.api(`/api/chats/${encodeURIComponent(chatId)}/files/content?${qs}`);
      if (cs.fileCache.get(filePath) !== reqEntry) return cs.fileCache.get(filePath);
      const isDirData = res.file?.kind === "directory";
      cs.fileCache.delete(filePath);
      cs.fileCache.set(filePath, {
        ...reqEntry,
        loading: false,
        isDirectory: isDirData,
        dirShowHidden: nextShowHidden,
        data: res.file || null,
        error: "",
        _dirProbed: Boolean(dirProbe),
        _highlightedRaw: null,
        _highlightedLang: "",
        _highlightedHtml: "",
      });
      if (isDirData) {
        const chat = getChatById(chatId);
        const resList = chat ? getChatResources(chat, cs) : [];
        for (const t of cs.tabs || []) {
          if (!t) continue;
          if (t.path === filePath) t.isDirectory = true;
          else if (t.kind === "resource" && t.resourceId && resList.find((x) => x.id === t.resourceId)?.path === filePath) {
            t.isDirectory = true;
          }
        }
      }
      pruneFileCache(cs, filePath);
    } catch (err) {
      if (cs.fileCache.get(filePath) !== reqEntry) return cs.fileCache.get(filePath);
      cs.fileCache.set(filePath, {
        ...reqEntry,
        loading: false,
        error: err.message || "读取文件失败",
        _dirProbed: Boolean(dirProbe),
      });
    }
    rerenderIfActiveFile(chatId, filePath);
    return cs.fileCache.get(filePath);
  }

  async function loadResourcesAndServers(chatId, { force = false, silent = false } = {}) {
    void hydrateBackgroundTabsIfNeeded(chatId, { force });
    const cs = getOrCreateChatState(chatId);
    if (cs.resourcesLoading && !force) return;
    if (cs.resourcesLoaded && !force) return;
    cs.resourcesLoading = true;
    const getActiveResSig = () => {
      const tab = cs.tabs.find((t) => t.id === cs.activeTabId);
      if (tab?.kind !== "resource" || !tab.resourceId) return "";
      const c = getChatById(chatId);
      const r = c ? getChatResources(c, cs).find((x) => x.id === tab.resourceId) : null;
      return r
        ? `${r.id}|${r.kind}|${r.subtype || ""}|${r.mimeType || ""}|${r.path || ""}|${r.url || ""}|${r.title || ""}|${r.status || ""}|${r.updatedAt || 0}|${r.summary || ""}`
        : "missing";
    };
    const prevActiveResSig = getActiveResSig();
    let resourcesUpdated = false;
    try {
      await ensureWorkspacesLoaded(chatId);
      const chat = getChatById(chatId);
      const cwd = getPrimaryCwd(chat, cs);
      const [resData, srvData] = await Promise.all([
        B.api(`/api/chats/${encodeURIComponent(chatId)}/resources`),
        B.api(`/api/chats/${encodeURIComponent(chatId)}/preview-servers${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`).catch(() => null),
      ]);
      if (Array.isArray(resData.resources)) {
        cs.resourcesList = resData.resources; resourcesUpdated = true; cs._resourcesAuthoritative = true;
        if (resData.resources.length > 0) { cs._resourcesHealAttempts = 0; cs._resourcesHealLastAt = 0; }
      }
      if (Array.isArray(resData.previewServers)) cs.previewServers = resData.previewServers;
      if (Array.isArray(resData.workspaces) && resData.workspaces.length) {
        cs.workspaces = resData.workspaces;
        cs.workspacesLoaded = true;
      }
      if (srvData) {
        if (Array.isArray(srvData.servers)) cs.previewServers = srvData.servers;
        if (srvData.detected) cs.previewDetected = srvData.detected;
        if (typeof srvData.previewDomain === "string" && srvData.previewDomain) {
          cs.previewDomain = srvData.previewDomain;
        }
      }
      cs.resourcesLoaded = true;
    } catch {
      cs.resourcesLoaded = true;
    } finally {
      cs.resourcesLoading = false;
      if (!silent) {
        rerenderIfActive(chatId, "resources");
        if (getActiveResSig() !== prevActiveResSig) {
          rerenderIfActive(chatId, "resource");
        }
        rerenderIfActive(chatId, "launcher");
        // On browser tab only rerender if active chat and no URL loaded or servers drawer open
        if (isVisibleWorkbenchForChat(chatId)) {
          const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
          if (activeTab?.kind === "browser") {
            const bView = getBrowserTabView(cs, activeTab.id);
            if (!getDisplayedBrowserUrl(bView) || bView.serversDrawerOpen) {
              renderWorkbenchShell({ forceBody: true });
            }
          }
        }
        refreshOverviewIfCurrent(chatId);
      } else if (resourcesUpdated && B?.state?.activeView?.kind === "chat" && B.state.activeView.id === chatId) {
        updateTopbarWorkbenchButton();
      }
    }
  }

  function triggerTabDataLoad(chatId, tab) {
    if (!tab) return;
    if (tab.kind === "launcher") {
      void ensureWorkspacesLoaded(chatId);
      void loadResourcesAndServers(chatId);
    } else if (tab.kind === "review") {
      void loadDiff(chatId, { force: !wb.chatStates.get(chatId)?.diffData });
    } else if (tab.kind === "files") {
      void loadDirEntries(chatId, "");
    } else if (tab.kind === "file" && tab.path) {
      void loadFileContent(chatId, tab.path);
    } else if (tab.kind === "resources" || tab.kind === "resource") {
      void loadResourcesAndServers(chatId, { force: true });
    } else if (tab.kind === "browser") {
      void loadResourcesAndServers(chatId);
      void hydrateTelemetryIfNeeded(chatId);
    } else if (tab.kind === "terminal") {
      void ensureWorkspacesLoaded(chatId);
    }
  }

  function rerenderIfActive(chatId, kind) {
    if (!isVisibleWorkbenchForChat(chatId)) return;
    const cs = wb.chatStates.get(chatId);
    const activeTab = cs?.tabs?.find((t) => t.id === cs.activeTabId);
    if (activeTab?.kind === kind) {
      renderWorkbenchShell({ forceBody: true });
    }
  }

  function rerenderIfActiveFile(chatId, filePath) {
    if (!isVisibleWorkbenchForChat(chatId)) return;
    const cs = wb.chatStates.get(chatId);
    const activeTab = cs?.tabs?.find((t) => t.id === cs.activeTabId);
    if (!activeTab) return;
    if (activeTab.kind === "file" && activeTab.path === filePath) {
      renderWorkbenchShell({ forceBody: true });
      return;
    }
    if (activeTab.kind === "resource") {
      if (activeTab.path === filePath) {
        renderWorkbenchShell({ forceBody: true });
        return;
      }
      if (activeTab.resourceId) {
        const chat = getChatById(chatId);
        const r = chat ? getChatResources(chat, cs).find((x) => x.id === activeTab.resourceId) : null;
        if (r && r.path === filePath) renderWorkbenchShell({ forceBody: true });
      }
    }
  }

  function refreshOverviewIfCurrent(chatId) {
    if (B?.state?.activeView?.kind === "chat" && B.state.activeView.id === chatId) {
      const chat = getChatById(chatId);
      const host = document.querySelector("#primaryPane [data-wb-overview-host]");
      if (chat && host) renderOverviewInto(chat, host);
      updateTopbarWorkbenchButton();
    }
  }

  function openResourceItem(chatId, res) {
    if (!res) return;
    if (isDirectoryResource(res) && res.path) {
      openWorkbenchTab(chatId, {
        kind: "resource",
        resourceId: res.id,
        path: res.path,
        isDirectory: true,
        title: res.title || pathBaseName(res.path) || "目录",
      });
      return;
    }
    if (res.kind === "browser" && res.url) {
      openWorkbenchTab(chatId, { kind: "browser", url: res.url, title: res.title || shortUrlTitle(res.url) });
      return;
    }
    if (res.kind === "doc" && res.path && !res.url) {
      openWorkbenchTab(chatId, { kind: "file", path: res.path, title: res.title || res.path.split("/").pop() || "文档" });
      return;
    }
    openWorkbenchTab(chatId, { kind: "resource", resourceId: res.id, title: res.title || resourceKindLabel(res) });
  }

  // ==================== View 1: New Tab / Omnibox Launcher ====================

  function buildOmniboxItems(chat, cs) {
    const q = cs.omniboxQuery.trim();
    const qLow = q.toLowerCase();
    const resources = getChatResources(chat, cs);
    const servers = getChatPreviewServers(chat, cs).filter((s) => s.status === "running" || s.status === "starting");
    const diffSum = getLatestChatDiffSummary(chat, cs);
    const members = chat.members || [];
    const busyCount = members.filter((m) => m.runtime?.busy || m.runtime?.inTurn).length;
    const items = [];

    if (q) {
      if (looksLikeUrl(q)) {
        const navUrl = normalizeNavUrl(q);
        if (navUrl) {
          items.push({
            type: "url",
            icon: WB_SVG.browser,
            title: `在浏览器打开 ${navUrl}`,
            sub: "内置浏览器预览",
            url: navUrl,
          });
        }
      } else {
        const searchUrl = resolveBrowserInputUrl(q);
        if (searchUrl) {
          items.push({
            type: "search",
            icon: WB_SVG.search,
            title: `使用 Google 搜索 “${q}”`,
            sub: "Google 搜索 · 在内置浏览器打开",
            url: searchUrl,
            tabTitle: `${q} - Google`,
          });
        }
      }
      const cmds = [
        { kind: "review", icon: WB_SVG.review, title: "变更评审", sub: "工作区与目标分支差异", keywords: "review diff git" },
        { kind: "files", icon: WB_SVG.files, title: "文件", sub: "目录树与多格式预览", keywords: "files open file tree" },
        { kind: "browser", icon: WB_SVG.browser, title: "浏览器", sub: "内置浏览器", keywords: "browser url preview" },
        { kind: "terminal", icon: WB_SVG.terminal, title: "终端", sub: "内置交互式 PTY 终端", keywords: "terminal pty shell bash zsh cmd" },
        { kind: "resources", icon: WB_SVG.resources, title: "资源中心", sub: "文档 / 测试 / 佐证", keywords: "resources docs tests" },
        { kind: "members", icon: WB_SVG.members, title: "群成员", sub: "角色分工与 MR 控制", keywords: "members roles agents" },
      ];
      for (const c of cmds) {
        if (`${c.title} ${c.sub} ${c.kind} ${c.keywords}`.toLowerCase().includes(qLow)) {
          items.push({ type: "cmd", ...c });
        }
      }
      for (const r of resources) {
        const hay = `${r.title || ""} ${r.path || ""} ${r.url || ""} ${r.summary || ""} ${r.kind || ""}`.toLowerCase();
        if (hay.includes(qLow)) {
          const cleanTitle = formatCleanResourceTitle(r, { maxLen: 56, fallback: "资源" });
          const cleanSub = cleanSingleLineText(r.summary || r.path || r.url || "", 72);
          items.push({
            type: "resource",
            icon: resourceKindIcon(r),
            title: cleanTitle,
            sub: `${resourceKindLabel(r)}${cleanSub && cleanSub !== cleanTitle ? ` · ${cleanSub}` : ""}`,
            resource: r,
          });
        }
      }
      for (const f of cs.omniboxFiles || []) {
        items.push({
          type: "file",
          icon: WB_SVG.files,
          title: f.name || f.relPath,
          sub: f.relPath || f.path,
          path: f.path,
        });
      }
      return items;
    }

    const diffMetaHtml = diffSum
      ? diffSum.added || diffSum.removed
        ? `<span class="diff-stat"><span class="diff-add">+${diffSum.added || 0}</span><span class="diff-del">-${diffSum.removed || 0}</span></span>`
        : diffSum.files
          ? `<span>${diffSum.files} 文件</span>`
          : ""
      : "";

    const browserMetaHtml = servers.length
      ? `<span class="wb-ov-status-dot is-active"></span><span>${servers.length} 运行中</span>`
      : "";

    const membersMetaHtml =
      busyCount > 0
        ? `<span class="wb-ov-status-dot is-active"></span><span class="wb-ov-busy-ratio">${busyCount}/${members.length}</span>`
        : members.length
          ? `<span>${members.length}</span>`
          : "";

    const primaryResCount = getPrimaryChatResources(chat, cs).length;

    return [
      { type: "cmd", kind: "review", icon: WB_SVG.review, title: "变更评审", metaHtml: diffMetaHtml },
      { type: "cmd", kind: "files", icon: WB_SVG.files, title: "文件" },
      { type: "cmd", kind: "browser", icon: WB_SVG.browser, title: "浏览器", metaHtml: browserMetaHtml },
      { type: "cmd", kind: "terminal", icon: WB_SVG.terminal, title: "终端" },
      { type: "cmd", kind: "resources", icon: WB_SVG.resources, title: "资源中心", metaHtml: primaryResCount ? `<span>${primaryResCount}</span>` : "" },
      { type: "cmd", kind: "members", icon: WB_SVG.members, title: "群成员", metaHtml: membersMetaHtml, hasChevron: true },
    ];
  }

  function clearOmniboxState(chatId) {
    const cs = wb.chatStates.get(chatId);
    if (!cs) return;
    clearTimeout(cs.omniboxTimer);
    cs.omniboxTimer = null;
    cs.omniboxQuery = "";
    cs.omniboxFiles = [];
    cs.omniboxSearching = false;
    cs.omniboxActiveIdx = 0;
  }

  function executeOmniboxItem(chatId, item) {
    if (!item) return;
    if (item.type === "url" || item.type === "search") {
      openWorkbenchTab(chatId, {
        kind: "browser",
        url: item.url,
        title: item.tabTitle || shortUrlTitle(item.url),
        fromLauncher: true,
      });
    } else if (item.type === "cmd") {
      openWorkbenchTab(chatId, { kind: item.kind, title: defaultTabTitle({ kind: item.kind }), fromLauncher: true });
    } else if (item.type === "resource") {
      openResourceItem(chatId, item.resource);
    } else if (item.type === "file") {
      openWorkbenchTab(chatId, { kind: "file", path: item.path, title: item.title });
    }
    clearOmniboxState(chatId);
  }

  function renderLauncherBody(chat, cs, bodyEl) {
    const resources = getChatResources(chat, cs);
    const runningServers = getChatPreviewServers(chat, cs).filter((s) => s.status === "running" || s.status === "starting");
    const items = buildOmniboxItems(chat, cs);
    if (cs.omniboxActiveIdx >= items.length) cs.omniboxActiveIdx = 0;

    const renderListHtml = () => {
      const listItems = buildOmniboxItems(chat, cs);
      if (cs.omniboxActiveIdx >= listItems.length) cs.omniboxActiveIdx = 0;
      const q = cs.omniboxQuery.trim();
      const rows = listItems
        .map(
          (it, idx) => `
        <button type="button" class="wb-launcher-item ${q && idx === cs.omniboxActiveIdx ? "active" : ""}" data-omni-idx="${idx}">
          <span class="wb-launcher-item-icon">${it.icon}</span>
          <span class="wb-launcher-item-main">
            <span class="wb-launcher-item-title">${esc(it.title)}</span>
            ${q && it.sub ? `<span class="wb-launcher-item-sub">${esc(it.sub)}</span>` : ""}
          </span>
          <span class="wb-launcher-item-right">
            ${!q && it.metaHtml ? it.metaHtml : ""}
            ${it.hasChevron ? WB_SVG.chevRight : ""}
          </span>
        </button>`,
        )
        .join("");

      if (q) {
        const loadingLine = cs.omniboxSearching ? '<div class="muted" style="padding:8px 12px;font-size:11.5px;">正在检索工作区文件...</div>' : "";
        return rows || loadingLine || '<div class="wb-empty">无匹配文件、资源或命令</div>';
      }

      const srvBlock = runningServers.length
        ? `<div class="wb-launcher-divider"></div>
           <div class="wb-launcher-sec-title">本地预览服务</div>
           ${runningServers
             .map(
               (s) => `
             <button type="button" class="wb-launcher-item" data-launch-url="${esc(s.url || "")}" data-launch-title="${esc(s.label || "本地服务")}" title="${esc(s.url || s.command || "")}">
               <span class="wb-launcher-item-icon"><span class="wb-ov-status-dot is-active"></span></span>
               <span class="wb-launcher-item-main">
                 <span class="wb-launcher-item-title">${esc(cleanSingleLineText(s.label || s.domain || s.command || "本地服务", 48))}</span>
                 ${s.url ? `<span class="wb-launcher-item-sub mono">${esc(s.url)}</span>` : ""}
               </span>
               <span class="wb-launcher-item-right">${WB_SVG.chevRight}</span>
             </button>`,
             )
             .join("")}`
        : "";

      const primaryResources = getPrimaryChatResources(chat, cs);
      const { picked: recentRes } = pickCompactRecentResources(primaryResources, 5);
      const resBlock = recentRes.length
        ? `<div class="wb-launcher-divider"></div>
           <div class="wb-launcher-sec-title">近期资源</div>
           ${recentRes
             .map(
               ({ res: r, cleanTitle }) => `
             <button type="button" class="wb-launcher-item is-compact" data-launch-res="${esc(r.id)}" title="${esc(cleanSingleLineText(r.summary || r.title || r.path || r.url || "", 200))}">
               <span class="wb-launcher-item-icon">${resourceKindIcon(r)}</span>
               <span class="wb-launcher-item-main">
                 <span class="wb-launcher-item-title">${esc(cleanTitle)}</span>
               </span>
               <span class="wb-launcher-item-right">${esc(resourceKindLabel(r))}</span>
             </button>`,
             )
             .join("")}`
        : "";

      return rows + srvBlock + resBlock;
    };

    bodyEl.innerHTML = `
      <div class="wb-launcher">
        <div class="wb-omnibox-row">
          <div class="wb-omnibox-wrap">
            <span class="wb-omnibox-icon">${WB_SVG.search}</span>
            <input type="text" class="wb-omnibox-input" data-wb-omnibox value="${esc(cs.omniboxQuery)}" placeholder="输入网址、Google 搜索，或检索文件与工具..." autocomplete="off" spellcheck="false" />
            <button type="button" class="wb-omnibox-clear ${cs.omniboxQuery ? "" : "hidden"}" data-wb-omni-clear title="清空">${WB_SVG.close}</button>
          </div>
          <button type="button" class="icon-btn" data-wb-omni-menu-btn title="快捷操作" aria-label="快捷操作">${WB_SVG.dots}</button>
          <div class="wb-ov-menu hidden" data-wb-omni-menu style="top:44px;right:0;">
            <button type="button" class="wb-ov-menu-item" data-omni-act="add-resource">${WB_SVG.plus}<span>手动添加资源</span></button>
            <button type="button" class="wb-ov-menu-item" data-omni-act="toggle-ov-pin">${WB_SVG.pin}<span>${wb.overviewPinned ? "取消固定概览卡片" : "固定概览卡片"}</span></button>
            <button type="button" class="wb-ov-menu-item" data-omni-act="refresh">${WB_SVG.reload}<span>刷新工作区与资源</span></button>
          </div>
        </div>
        <div class="wb-launcher-list" data-wb-omni-list>${renderListHtml()}</div>
      </div>`;

    const input = bodyEl.querySelector("[data-wb-omnibox]");
    const listWrap = bodyEl.querySelector("[data-wb-omni-list]");
    const clearBtn = bodyEl.querySelector("[data-wb-omni-clear]");

    const bindListClicks = () => {
      const currentItems = buildOmniboxItems(chat, cs);
      listWrap.querySelectorAll("[data-omni-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.getAttribute("data-omni-idx"));
          if (currentItems[idx]) executeOmniboxItem(chat.id, currentItems[idx]);
        });
      });
      listWrap.querySelectorAll("[data-launch-url]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const u = btn.getAttribute("data-launch-url");
          const t = btn.getAttribute("data-launch-title");
          if (u) openWorkbenchTab(chat.id, { kind: "browser", url: u, title: t, fromLauncher: true });
        });
      });
      listWrap.querySelectorAll("[data-launch-res]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const rid = btn.getAttribute("data-launch-res");
          const r = resources.find((x) => x.id === rid);
          if (r) openResourceItem(chat.id, r);
        });
      });
    };

    const refreshList = () => {
      listWrap.innerHTML = renderListHtml();
      bindListClicks();
    };

    bindListClicks();

    const triggerFileSearch = (q) => {
      clearTimeout(cs.omniboxTimer);
      if (!q.trim() || looksLikeUrl(q) || !resolveBrowserInputUrl(q)) {
        cs.omniboxFiles = [];
        cs.omniboxSearching = false;
        refreshList();
        return;
      }
      cs.omniboxSearching = true;
      refreshList();
      cs.omniboxTimer = setTimeout(async () => {
        const cwd = getPrimaryCwd(chat, cs);
        try {
          const qs = new URLSearchParams({ q: q.trim(), showHidden: "0" });
          if (cwd) qs.set("cwd", cwd);
          const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/files/search?${qs.toString()}`);
          if (cs.omniboxQuery.trim() !== q.trim()) return;
          cs.omniboxFiles = (res.results?.files || []).slice(0, 12);
        } catch {
          cs.omniboxFiles = [];
        } finally {
          cs.omniboxSearching = false;
          if (listWrap.isConnected) refreshList();
        }
      }, 170);
    };

    input?.addEventListener("input", () => {
      cs.omniboxQuery = input.value;
      cs.omniboxActiveIdx = 0;
      clearBtn?.classList.toggle("hidden", !input.value);
      triggerFileSearch(input.value);
    });

    input?.addEventListener("keydown", (ev) => {
      const curItems = buildOmniboxItems(chat, cs);
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (curItems.length) {
          cs.omniboxActiveIdx = (cs.omniboxActiveIdx + 1) % curItems.length;
          refreshList();
        }
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        if (curItems.length) {
          cs.omniboxActiveIdx = (cs.omniboxActiveIdx - 1 + curItems.length) % curItems.length;
          refreshList();
        }
      } else if (ev.key === "Enter") {
        if (ev.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        const q = input.value.trim();
        if (input.value !== cs.omniboxQuery) {
          cs.omniboxQuery = input.value;
          cs.omniboxActiveIdx = 0;
        }
        const nextItems = buildOmniboxItems(chat, cs);
        if (cs.omniboxActiveIdx >= nextItems.length) cs.omniboxActiveIdx = 0;
        if (nextItems[cs.omniboxActiveIdx]) {
          executeOmniboxItem(chat.id, nextItems[cs.omniboxActiveIdx]);
          return;
        }
        if (q && !resolveBrowserInputUrl(q)) {
          B.showToast("仅支持有效的 http:// 或 https:// 网址", true);
        }
      } else if (ev.key === "Escape" && input.value) {
        ev.stopPropagation();
        input.value = "";
        cs.omniboxQuery = "";
        cs.omniboxFiles = [];
        clearBtn?.classList.add("hidden");
        refreshList();
      }
    });

    clearBtn?.addEventListener("click", () => {
      if (!input) return;
      input.value = "";
      cs.omniboxQuery = "";
      cs.omniboxFiles = [];
      clearBtn.classList.add("hidden");
      refreshList();
      input.focus();
    });

    const omniMenu = bodyEl.querySelector("[data-wb-omni-menu]");
    bodyEl.querySelector("[data-wb-omni-menu-btn]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      omniMenu?.classList.toggle("hidden");
    });
    bodyEl.querySelectorAll("[data-omni-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        omniMenu?.classList.add("hidden");
        const act = btn.getAttribute("data-omni-act");
        if (act === "add-resource") {
          cs.addResourceOpen = true;
          openWorkbenchTab(chat.id, { kind: "resources", title: "资源中心" });
        } else if (act === "toggle-ov-pin") {
          wb.overviewPinned = !wb.overviewPinned;
          saveLS(LS_OVERVIEW_PINNED, wb.overviewPinned);
          B.showToast(wb.overviewPinned ? "已固定概览卡片（收起工作台后可见）" : "已取消固定概览卡片");
          renderWorkbenchShell({ forceBody: true });
        } else if (act === "refresh") {
          void ensureWorkspacesLoaded(chat.id, { force: true });
          void loadResourcesAndServers(chat.id, { force: true });
          B.showToast("已刷新工作区与会话资源");
        }
      });
    });

    setTimeout(() => {
      if (input && input.isConnected) input.focus();
    }, 20);
  }

  // ==================== View 2: Review (Code Diff & Git Actions & Inline Comments) ====================

  function isGitApiUnavailableError(err) {
    if (!err) return false;
    if (err.status === 404 || err.status === 501) return true;
    const msg = String(err.message || "");
    return /\b(404|501|not found)\b/i.test(msg);
  }

  function getDiffFileAllLines(file) {
    const out = [];
    for (const h of file?.hunks || []) {
      for (const l of h.lines || []) out.push(l);
    }
    return out;
  }

  function buildDiffLineRangeLabel(pickedLines) {
    const lineNums = (pickedLines || []).map((l) => l?.newLine || l?.oldLine).filter(Boolean);
    if (!lineNums.length) return "";
    return lineNums[0] === lineNums[lineNums.length - 1]
      ? `L${lineNums[0]}`
      : `L${lineNums[0]}-L${lineNums[lineNums.length - 1]}`;
  }

  function buildDiffSnippet(pickedLines) {
    return (pickedLines || [])
      .map((l) => `${l.type === "add" ? "+" : l.type === "del" ? "-" : " "}${l.content ?? ""}`)
      .join("\n");
  }

  function formatReviewCommentsForChat(comments) {
    const list = (Array.isArray(comments) ? comments : []).filter((c) => c && String(c.comment || "").trim());
    if (!list.length) return "";
    const fileCount = new Set(list.map((c) => c.filePath || "(unknown)")).size;
    const header = `以下是我在代码变更评审中的 ${list.length} 条批注（涉及 ${fileCount} 个文件），请逐条处理：\n`;
    const blocks = list.map((c, idx) => {
      const loc = `${c.filePath || ""}${c.lineLabel ? `:${c.lineLabel}` : ""}`;
      const snippetPart = c.snippet
        ? `\n\`\`\`diff\n${String(c.snippet).trimEnd()}\n\`\`\``
        : "";
      return `\n### ${idx + 1}. \`${loc}\`${snippetPart}\n**批注**：${String(c.comment).trim()}`;
    });
    return `${header}${blocks.join("\n")}\n`;
  }

  function formatPlanAnnotationsForChat(filePath, annotations) {
    const list = (Array.isArray(annotations) ? annotations : []).filter((a) => a && String(a.comment || "").trim());
    if (!list.length) return "";
    const docLabel = String(filePath || "文档").trim();
    const header = `以下是我在文档 \`${docLabel}\` 中的 ${list.length} 条划词批注，请结合上下文处理：\n`;
    const blocks = list.map((a, idx) => {
      const quotedLines = String(a.quote || "")
        .trim()
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join("\n");
      const quotePart = quotedLines ? `\n${quotedLines}` : "";
      return `\n${idx + 1}. 选中片段：${quotePart}\n   **批注**：${String(a.comment).trim()}`;
    });
    return `${header}${blocks.join("\n")}\n`;
  }

  function renderWorkspaceSwitcherHtml(cs) {
    if (!cs.workspaces || cs.workspaces.length <= 1) return "";
    return `
      <select class="wb-select" data-wb-ws-select title="切换工作区目录">
        ${cs.workspaces
          .map(
            (w) =>
              `<option value="${esc(w.path)}" ${w.path === cs.selectedCwd ? "selected" : ""}>${esc(w.label || B.shortDirLabel(w.path))}${w.memberLabels?.length ? ` (${esc(w.memberLabels.join("、"))})` : ""}</option>`,
          )
          .join("")}
      </select>`;
  }

  function buildSplitDiffRows(hunk) {
    const lines = hunk.lines || [];
    const pairs = [];
    let i = 0;
    while (i < lines.length) {
      const l = lines[i];
      if (l.type === "del" || l.type === "add") {
        const dels = [];
        const adds = [];
        while (i < lines.length && lines[i].type === "del") dels.push({ line: lines[i], idx: i++ });
        while (i < lines.length && lines[i].type === "add") adds.push({ line: lines[i], idx: i++ });
        const n = Math.max(dels.length, adds.length);
        for (let k = 0; k < n; k++) {
          pairs.push({ left: dels[k] || null, right: adds[k] || null });
        }
      } else {
        pairs.push({ left: { line: l, idx: i }, right: { line: l, idx: i } });
        i++;
      }
    }
    return pairs;
  }

  async function loadGitBranches(chatId, { force = false } = {}) {
    const cs = getOrCreateChatState(chatId);
    if (cs.diffBranchesLoading) return;
    if (cs.diffBranches && !force) return;
    const chat = getChatById(chatId);
    const cwd = getPrimaryCwd(chat, cs);
    cs.diffBranchesLoading = true;
    cs.diffBranchesError = "";
    rerenderIfActive(chatId, "review");
    try {
      const qs = new URLSearchParams();
      if (cwd) qs.set("cwd", cwd);
      const res = await B.api(`/api/chats/${encodeURIComponent(chatId)}/git/branches${qs.toString() ? `?${qs.toString()}` : ""}`);
      cs.diffBranches = {
        current: res.current || cs.diffData?.branch || "",
        branches: Array.isArray(res.branches) ? res.branches : Array.isArray(res.local) ? res.local : [],
      };
    } catch (err) {
      cs.diffBranchesError = isGitApiUnavailableError(err)
        ? "Git 分支接口暂未挂载（待服务端集成）"
        : err.message || "加载分支列表失败";
    } finally {
      cs.diffBranchesLoading = false;
      rerenderIfActive(chatId, "review");
    }
  }

  function renderInlineCommentsAfterRow(cs, filePath, anchorIndices, colSpan) {
    const idxList = Array.isArray(anchorIndices)
      ? anchorIndices.filter((n) => typeof n === "number" && n >= 0)
      : typeof anchorIndices === "number" && anchorIndices >= 0
        ? [anchorIndices]
        : [];
    if (!idxList.length) return "";
    const idxSet = new Set(idxList);
    const matched = (cs.diffComments || []).filter(
      (c) => c.filePath === filePath && idxSet.has(c.endIdx),
    );
    const draft =
      cs.diffDraftComment &&
      cs.diffDraftComment.filePath === filePath &&
      idxSet.has(cs.diffDraftComment.endIdx)
        ? cs.diffDraftComment
        : null;

    if (!matched.length && !draft) return "";

    const cardsHtml = matched
      .map((c) => {
        if (draft && draft.editingId === c.id) return "";
        return `
        <div class="wb-diff-comment-card" data-diff-comment-id="${esc(c.id)}">
          <div class="wb-diff-comment-head">
            <span class="wb-diff-comment-loc mono">${WB_SVG.comment}<span>${esc(c.lineLabel || `行 ${c.endIdx + 1}`)}</span></span>
            <div class="wb-diff-comment-acts">
              <button type="button" class="wb-btn" style="height:21px;padding:0 7px;font-size:10.6px;" data-edit-diff-comment="${esc(c.id)}">编辑</button>
              <button type="button" class="wb-btn danger" style="height:21px;padding:0 7px;font-size:10.6px;" data-del-diff-comment="${esc(c.id)}">删除</button>
            </div>
          </div>
          <div class="wb-diff-comment-body">${esc(c.comment)}</div>
        </div>`;
      })
      .join("");

    const editorHtml = draft
      ? `<div class="wb-diff-comment-editor" data-diff-comment-editor>
          <div class="wb-diff-comment-editor-head">
            <span class="mono">${WB_SVG.comment}<span>${draft.editingId ? "编辑批注" : "添加行内批注"} · ${esc(filePath)} (${draft.endIdx - draft.startIdx + 1} 行)</span></span>
          </div>
          <textarea class="wb-diff-comment-textarea" data-diff-comment-input rows="3" placeholder="输入评审意见…">${esc(draft.text || "")}</textarea>
          <div class="wb-diff-comment-editor-foot">
            <button type="button" class="wb-btn" data-cancel-diff-comment>取消</button>
            <button type="button" class="wb-btn primary" data-save-diff-comment>${draft.editingId ? "更新批注" : "保存批注"}</button>
          </div>
        </div>`
      : "";

    return `<tr class="wb-diff-comment-row"><td colspan="${colSpan}"><div class="wb-diff-comment-stack">${cardsHtml}${editorHtml}</div></td></tr>`;
  }

  function renderReviewBody(chat, cs, bodyEl) {
    const diff = cs.diffData;
    const summary = diff?.summary || { files: 0, added: 0, removed: 0 };
    const cwd = getPrimaryCwd(chat, cs);
    const branchLabel = diff?.isGitRepo
      ? cs.diffMode === "branch" && diff.baseRef
        ? `${diff.branch || "HEAD"} vs ${diff.targetBranch || diff.baseRef}`
        : diff.branch || "HEAD"
      : "";
    const commentCountByFile = new Map();
    for (const c of cs.diffComments || []) {
      commentCountByFile.set(c.filePath, (commentCountByFile.get(c.filePath) || 0) + 1);
    }

    let contentHtml = "";
    if (cs.diffLoading) {
      contentHtml = '<div class="wb-empty"><span class="shimmer-text">正在加载代码变更...</span></div>';
    } else if (cs.diffError) {
      contentHtml = `<div class="wb-empty" style="color:var(--red-fg)"><span>${esc(cs.diffError)}</span><button type="button" class="wb-btn" data-wb-diff-refresh>重试</button></div>`;
    } else if (!diff) {
      contentHtml = '<div class="wb-empty">暂无代码变更</div>';
    } else if (!diff.isGitRepo) {
      contentHtml = `<div class="wb-empty"><span>当前目录不是 Git 仓库</span><span class="mono">${esc(diff.cwd || "")}</span></div>`;
    } else if (!diff.files?.length) {
      contentHtml = `<div class="wb-empty"><span>${cs.diffMode === "branch" ? "相对目标分支暂无代码差异" : "工作区干净，暂无未提交变更"}</span></div>`;
    } else {
      const sel = cs.diffSelection;
      const canMutateGit = Boolean(diff.isGitRepo && cs.diffMode === "working");
      contentHtml = `<div class="wb-diff-list">${diff.files
        .map((f, fIdx) => {
          const collapsed = cs.diffCollapsedFiles.has(f.path);
          const statusChar = String(f.status || "M").slice(0, 1).toUpperCase();
          const fullPath = f.path.startsWith("/") ? f.path : `${(diff.cwd || "").replace(/\/+$/, "")}/${f.path}`;
          const fileCommentsCount = commentCountByFile.get(f.path) || 0;
          const isBusyFile = cs.diffGitActionBusyPath === f.path;

          let hunksHtml = "";
          if (f.isBinary) {
            hunksHtml = '<div class="muted" style="padding:10px 12px;font-size:11.5px;">二进制文件，无法展示文本差异</div>';
          } else if (!f.hunks?.length) {
            hunksHtml = '<div class="muted" style="padding:10px 12px;font-size:11.5px;">无文本行改动</div>';
          } else {
            let flatIdx = 0;
            hunksHtml = f.hunks
              .map((h) => {
                const hunkStart = flatIdx;
                let tableHtml = "";
                if (cs.diffView === "split") {
                  const pairs = buildSplitDiffRows(h);
                  flatIdx += (h.lines || []).length;
                  tableHtml = `<table class="wb-diff-split-table"><tbody>${pairs
                    .map((p) => {
                      const lIdx = p.left ? hunkStart + p.left.idx : -1;
                      const rIdx = p.right ? hunkStart + p.right.idx : -1;
                      const lType = p.left ? p.left.line.type : "empty";
                      const rType = p.right ? p.right.line.type : "empty";
                      const lSel = sel && sel.filePath === f.path && lIdx >= sel.startIdx && lIdx <= sel.endIdx;
                      const rSel = sel && sel.filePath === f.path && rIdx >= sel.startIdx && rIdx <= sel.endIdx;
                      const inlineComments = renderInlineCommentsAfterRow(cs, f.path, [lIdx, rIdx], 4);
                      return `<tr>
                        <td class="wb-diff-ln wb-diff-split-cell type-${esc(lType)} ${lSel ? "is-selected" : ""}">${p.left?.line.oldLine ?? ""}</td>
                        <td class="wb-diff-code split-old wb-diff-split-cell type-${esc(lType)} ${lSel ? "is-selected" : ""}" ${lIdx >= 0 ? `data-diff-line="${fIdx}:${lIdx}"` : ""}>${esc(p.left?.line.content ?? "")}</td>
                        <td class="wb-diff-ln wb-diff-split-cell type-${esc(rType)} ${rSel ? "is-selected" : ""}">${p.right?.line.newLine ?? ""}</td>
                        <td class="wb-diff-code wb-diff-split-cell type-${esc(rType)} ${rSel ? "is-selected" : ""}" ${rIdx >= 0 ? `data-diff-line="${fIdx}:${rIdx}"` : ""}>${esc(p.right?.line.content ?? "")}</td>
                      </tr>${inlineComments}`;
                    })
                    .join("")}</tbody></table>`;
                } else {
                  tableHtml = `<table class="wb-diff-table"><tbody>${(h.lines || [])
                    .map((line) => {
                      const idx = flatIdx++;
                      const isSel = sel && sel.filePath === f.path && idx >= sel.startIdx && idx <= sel.endIdx;
                      const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
                      const inlineComments = renderInlineCommentsAfterRow(cs, f.path, idx, 4);
                      return `<tr class="wb-diff-row type-${esc(line.type || "ctx")} ${isSel ? "is-selected" : ""}" data-diff-line="${fIdx}:${idx}">
                        <td class="wb-diff-ln">${line.oldLine ?? ""}</td>
                        <td class="wb-diff-ln">${line.newLine ?? ""}</td>
                        <td class="wb-diff-sign">${sign}</td>
                        <td class="wb-diff-code">${esc(line.content ?? "")}</td>
                      </tr>${inlineComments}`;
                    })
                    .join("")}</tbody></table>`;
                }
                return `<div class="wb-hunk-head">${esc(h.header || "")}</div>${tableHtml}`;
              })
              .join("");
            if (f.truncated) {
              hunksHtml += '<div class="muted" style="padding:6px 12px;font-size:11px;">部分变更行已截断</div>';
            }
          }

          return `
          <div class="wb-diff-file ${collapsed ? "collapsed" : ""}" data-diff-file="${esc(f.path)}">
            <div class="wb-diff-file-head" data-toggle-diff-file="${esc(f.path)}">
              <span class="wb-status-badge wb-status-${esc(statusChar)}">${esc(statusChar)}</span>
              <span class="wb-diff-path" title="${esc(f.path)}">${esc(f.oldPath && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path)}</span>
              ${fileCommentsCount ? `<span class="wb-diff-comment-pill" title="${fileCommentsCount} 条行内批注">${WB_SVG.comment}<span>${fileCommentsCount}</span></span>` : ""}
              <span class="diff-stat"><span class="diff-add">+${f.added || 0}</span><span class="diff-del">-${f.removed || 0}</span></span>
              <div class="wb-diff-file-actions">
                ${
                  canMutateGit
                    ? `<button type="button" class="wb-btn wb-git-mini-btn" ${isBusyFile ? "disabled" : ""} data-git-stage="${esc(f.path)}" title="暂存该文件 (git add)">暂存</button>
                       <button type="button" class="wb-btn wb-git-mini-btn" ${isBusyFile ? "disabled" : ""} data-git-unstage="${esc(f.path)}" title="取消暂存 (git reset HEAD)">取消暂存</button>
                       <button type="button" class="wb-btn wb-git-mini-btn danger" ${isBusyFile ? "disabled" : ""} data-git-discard="${esc(f.path)}" title="撤销该文件变更">撤销</button>`
                    : ""
                }
                <button type="button" class="wb-btn wb-git-mini-btn" data-open-diff-file="${esc(fullPath)}" data-open-diff-name="${esc(f.path.split("/").pop() || f.path)}" title="在标签页预览完整文件">预览</button>
              </div>
            </div>
            <div class="wb-diff-file-body">${hunksHtml}</div>
          </div>`;
        })
        .join("")}</div>`;
    }

    const sel = cs.diffSelection;
    const quoteBarHtml = sel
      ? `<div class="wb-quote-bar">
           <span class="truncate mono">已选中 ${esc(sel.filePath)} (${sel.endIdx - sel.startIdx + 1} 行)</span>
           <div style="display:flex;gap:5px;flex-shrink:0;">
             <button type="button" class="wb-btn primary" data-wb-diff-add-comment>${WB_SVG.comment}<span>添加批注</span></button>
             <button type="button" class="wb-btn" data-wb-diff-quote>${WB_SVG.quote}<span>引用到对话</span></button>
             <button type="button" class="wb-btn" data-wb-diff-clear-sel>取消</button>
           </div>
         </div>`
      : "";

    const totalComments = (cs.diffComments || []).length;
    const commentFilesCount = commentCountByFile.size;
    const reviewQueueBarHtml = totalComments > 0
      ? `<div class="wb-review-queue-bar" data-wb-review-queue>
           <span class="wb-review-queue-info">${WB_SVG.comment}<span>已累积 <strong>${totalComments}</strong> 条批注 · ${commentFilesCount} 个文件</span></span>
           <div class="wb-review-queue-actions">
             <button type="button" class="wb-btn" data-wb-diff-clear-comments>清空</button>
             <button type="button" class="wb-btn primary" data-wb-diff-send-comments>将 ${totalComments} 条批注发给对话</button>
           </div>
         </div>`
      : "";

    const branchPopoverHtml = cs.diffBranchDropdownOpen
      ? `<div class="wb-git-branch-popover" data-wb-branch-popover>
           <div class="wb-git-branch-head">
             <span>切换或新建分支</span>
             <button type="button" class="wb-btn" style="height:22px;padding:0 6px;" data-wb-branch-refresh title="刷新分支">${WB_SVG.reload}</button>
           </div>
           ${
             cs.diffBranchesLoading
               ? '<div class="muted" style="padding:10px;font-size:11.5px;">正在读取分支...</div>'
               : cs.diffBranchesError
                 ? `<div class="wb-git-branch-err">${esc(cs.diffBranchesError)}</div>`
                 : `<div class="wb-git-branch-list">
                      ${
                        (cs.diffBranches?.branches || []).length
                          ? (cs.diffBranches.branches || [])
                              .map(
                                (b) => `<button type="button" class="wb-git-branch-item ${b.current || b.name === diff?.branch ? "active" : ""}" data-wb-checkout-branch="${esc(b.name)}">
                                  <span class="wb-git-branch-check">${b.current || b.name === diff?.branch ? WB_SVG.check : ""}</span>
                                  <span class="mono truncate">${esc(b.name)}</span>
                                  ${b.commit ? `<span class="muted mono" style="margin-left:auto;font-size:10.4px;">${esc(b.commit)}</span>` : ""}
                                </button>`,
                              )
                              .join("")
                          : '<div class="muted" style="padding:8px;font-size:11.4px;">暂无本地分支</div>'
                      }
                    </div>`
           }
           <div class="wb-git-branch-create">
             <input type="text" class="wb-git-branch-input" data-wb-new-branch-input value="${esc(cs.diffNewBranchName || "")}" placeholder="新分支名" autocomplete="off" spellcheck="false" />
             <button type="button" class="wb-btn primary" data-wb-create-branch-btn>新建</button>
           </div>
         </div>`
      : "";

    const commitPanelHtml = cs.diffCommitOpen && diff?.isGitRepo
      ? `<div class="wb-commit-panel" data-wb-commit-panel>
           <textarea class="wb-diff-comment-textarea" data-wb-commit-msg rows="2" placeholder="提交说明…">${esc(cs.diffCommitMsg || "")}</textarea>
           <div class="wb-commit-panel-foot">
             <label class="wb-commit-check">
               <input type="checkbox" data-wb-commit-stage-all ${cs.diffCommitStageAll ? "checked" : ""} />
               <span>提交前暂存全部变更</span>
             </label>
             <div style="display:flex;gap:5px;">
               <button type="button" class="wb-btn" data-wb-commit-cancel>取消</button>
               <button type="button" class="wb-btn primary" data-wb-commit-submit ${cs.diffCommitBusy ? "disabled" : ""}>${cs.diffCommitBusy ? "提交中..." : "提交变更"}</button>
             </div>
           </div>
         </div>`
      : "";

    bodyEl.innerHTML = `
      <div class="wb-review-wrap">
        <div class="wb-subbar">
          <div class="wb-subbar-left">
            ${renderWorkspaceSwitcherHtml(cs)}
            <div class="t3-seg">
              <button type="button" class="t3-seg-btn ${cs.diffMode === "working" ? "active" : ""}" data-wb-diff-mode="working">工作区变更</button>
              <button type="button" class="t3-seg-btn ${cs.diffMode === "branch" ? "active" : ""}" data-wb-diff-mode="branch">对比目标分支</button>
            </div>
          </div>
          <div class="wb-subbar-right">
            <div class="t3-seg">
              <button type="button" class="t3-seg-btn ${cs.diffView === "unified" ? "active" : ""}" data-wb-diff-view="unified">单栏</button>
              <button type="button" class="t3-seg-btn ${cs.diffView === "split" ? "active" : ""}" data-wb-diff-view="split">分栏</button>
            </div>
            <button type="button" class="wb-btn" data-wb-diff-refresh title="刷新变更">${WB_SVG.reload}</button>
          </div>
        </div>
        ${
          diff?.isGitRepo
            ? `<div class="wb-diff-summary-bar" style="position:relative;">
                 <div class="wb-diff-branch-wrap">
                   <button type="button" class="wb-git-branch-trigger" data-wb-branch-btn title="切换或新建分支">
                     ${WB_SVG.gitBranch}
                     <span class="mono truncate">${esc(branchLabel)}</span>
                     ${WB_SVG.chevDown}
                   </button>
                   ${branchPopoverHtml}
                 </div>
                 <span style="display:inline-flex;align-items:center;gap:8px;flex-shrink:0;">
                   <span>${summary.files || 0} 文件</span>
                   <span class="diff-stat"><span class="diff-add">+${summary.added || 0}</span><span class="diff-del">-${summary.removed || 0}</span></span>
                   <button type="button" class="wb-btn ${cs.diffCommitOpen ? "active" : ""}" style="height:23px;padding:0 8px;font-size:11px;" data-wb-commit-toggle title="快捷提交当前变更">${WB_SVG.commit}<span>提交</span></button>
                 </span>
               </div>
               ${commitPanelHtml}`
            : ""
        }
        <div class="wb-scroll" data-wb-diff-scroll>
          ${contentHtml}
          ${quoteBarHtml}
        </div>
        ${reviewQueueBarHtml}
      </div>`;

    bodyEl.querySelector("[data-wb-ws-select]")?.addEventListener("change", (ev) => {
      cs.selectedCwd = ev.target.value;
      cs.diffData = null;
      cs.diffBranches = null;
      void loadDiff(chat.id, { force: true });
    });

    bodyEl.querySelectorAll("[data-wb-diff-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = btn.getAttribute("data-wb-diff-mode");
        if (cs.diffMode === m) return;
        cs.diffMode = m;
        cs.diffData = null;
        void loadDiff(chat.id, { force: true });
      });
    });

    bodyEl.querySelectorAll("[data-wb-diff-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cs.diffView = btn.getAttribute("data-wb-diff-view");
        renderWorkbenchShell({ forceBody: true });
      });
    });

    bodyEl.querySelector("[data-wb-diff-refresh]")?.addEventListener("click", () => {
      void loadDiff(chat.id, { force: true });
    });

    // Branch switcher dropdown
    bodyEl.querySelector("[data-wb-branch-btn]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      cs.diffBranchDropdownOpen = !cs.diffBranchDropdownOpen;
      if (cs.diffBranchDropdownOpen) {
        void loadGitBranches(chat.id, { force: true });
      }
      renderWorkbenchShell({ forceBody: true });
    });

    bodyEl.querySelector("[data-wb-branch-refresh]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void loadGitBranches(chat.id, { force: true });
    });

    const performBranchCheckout = async (branchName, create = false) => {
      const targetBranch = String(branchName || "").trim();
      if (!targetBranch) {
        B.showToast("请输入有效的分支名", true);
        return;
      }
      try {
        await B.api(`/api/chats/${encodeURIComponent(chat.id)}/git/checkout`, {
          method: "POST",
          body: JSON.stringify({ cwd, branch: targetBranch, create }),
        });
        cs.diffBranchDropdownOpen = false;
        cs.diffNewBranchName = "";
        cs.diffBranches = null;
        cs.diffData = null;
        B.showToast(create ? `已新建并切换到分支 ${targetBranch}` : `已切换到分支 ${targetBranch}`);
        void loadDiff(chat.id, { force: true });
      } catch (err) {
        if (isGitApiUnavailableError(err)) {
          B.showToast("Git 分支切换接口暂未挂载，待服务端集成后可用", true);
        } else {
          B.showToast(`切换分支失败: ${err.message}`, true);
        }
      }
    };

    bodyEl.querySelectorAll("[data-wb-checkout-branch]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const b = btn.getAttribute("data-wb-checkout-branch");
        if (b && b !== diff?.branch) {
          void performBranchCheckout(b, false);
        } else {
          cs.diffBranchDropdownOpen = false;
          renderWorkbenchShell({ forceBody: true });
        }
      });
    });

    const newBranchInput = bodyEl.querySelector("[data-wb-new-branch-input]");
    newBranchInput?.addEventListener("input", () => {
      cs.diffNewBranchName = newBranchInput.value;
    });
    newBranchInput?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void performBranchCheckout(newBranchInput.value, true);
      }
    });
    bodyEl.querySelector("[data-wb-create-branch-btn]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void performBranchCheckout(newBranchInput?.value || cs.diffNewBranchName, true);
    });

    // Quick Commit panel
    bodyEl.querySelector("[data-wb-commit-toggle]")?.addEventListener("click", () => {
      cs.diffCommitOpen = !cs.diffCommitOpen;
      cs.diffBranchDropdownOpen = false;
      renderWorkbenchShell({ forceBody: true });
      if (cs.diffCommitOpen) {
        setTimeout(() => bodyEl.querySelector("[data-wb-commit-msg]")?.focus?.(), 20);
      }
    });

    const commitMsgEl = bodyEl.querySelector("[data-wb-commit-msg]");
    const submitCommit = async () => {
      const msg = String(commitMsgEl?.value ?? cs.diffCommitMsg ?? "").trim();
      if (!msg) {
        B.showToast("请输入提交说明", true);
        commitMsgEl?.focus?.();
        return;
      }
      cs.diffCommitBusy = true;
      renderWorkbenchShell({ forceBody: true });
      try {
        const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/git/commit`, {
          method: "POST",
          body: JSON.stringify({ cwd, message: msg, stageAll: Boolean(cs.diffCommitStageAll) }),
        });
        cs.diffCommitMsg = "";
        cs.diffCommitOpen = false;
        cs.diffData = null;
        B.showToast(`提交成功${res?.shortCommit ? ` (${res.shortCommit})` : ""}`);
        void loadDiff(chat.id, { force: true });
      } catch (err) {
        if (isGitApiUnavailableError(err)) {
          B.showToast("Git 提交接口暂未挂载，待服务端集成后可用", true);
        } else {
          B.showToast(`提交失败: ${err.message}`, true);
        }
      } finally {
        cs.diffCommitBusy = false;
        rerenderIfActive(chat.id, "review");
      }
    };

    commitMsgEl?.addEventListener("input", () => {
      cs.diffCommitMsg = commitMsgEl.value;
    });
    commitMsgEl?.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        void submitCommit();
      } else if (ev.key === "Escape") {
        cs.diffCommitOpen = false;
        renderWorkbenchShell({ forceBody: true });
      }
    });
    bodyEl.querySelector("[data-wb-commit-stage-all]")?.addEventListener("change", (ev) => {
      cs.diffCommitStageAll = Boolean(ev.target.checked);
    });
    bodyEl.querySelector("[data-wb-commit-cancel]")?.addEventListener("click", () => {
      cs.diffCommitOpen = false;
      renderWorkbenchShell({ forceBody: true });
    });
    bodyEl.querySelector("[data-wb-commit-submit]")?.addEventListener("click", () => {
      void submitCommit();
    });

    // File-level Git actions: stage / unstage / discard
    const runFileGitAction = async (action, filePath) => {
      if (!filePath) return;
      if (action === "discard") {
        const confirmed =
          typeof window.confirm === "function"
            ? window.confirm(`确认撤销文件「${filePath}」的本地修改？未提交改动将不可恢复。`)
            : true;
        if (!confirmed) return;
      }
      cs.diffGitActionBusyPath = filePath;
      renderWorkbenchShell({ forceBody: true });
      try {
        await B.api(`/api/chats/${encodeURIComponent(chat.id)}/git/${action}`, {
          method: "POST",
          body: JSON.stringify({ cwd, filePath }),
        });
        const labelMap = { stage: "已暂存", unstage: "已取消暂存", discard: "已撤销变更" };
        B.showToast(`${labelMap[action] || "操作成功"}: ${filePath}`);
        cs.diffData = null;
        void loadDiff(chat.id, { force: true });
      } catch (err) {
        if (isGitApiUnavailableError(err)) {
          B.showToast("Git 操作接口暂未挂载，待服务端集成后可用", true);
        } else {
          B.showToast(`Git 操作失败: ${err.message}`, true);
        }
      } finally {
        cs.diffGitActionBusyPath = "";
        rerenderIfActive(chat.id, "review");
      }
    };

    bodyEl.querySelectorAll("[data-git-stage]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void runFileGitAction("stage", btn.getAttribute("data-git-stage"));
      });
    });
    bodyEl.querySelectorAll("[data-git-unstage]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void runFileGitAction("unstage", btn.getAttribute("data-git-unstage"));
      });
    });
    bodyEl.querySelectorAll("[data-git-discard]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void runFileGitAction("discard", btn.getAttribute("data-git-discard"));
      });
    });

    bodyEl.querySelectorAll("[data-toggle-diff-file]").forEach((head) => {
      head.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-open-diff-file],[data-git-stage],[data-git-unstage],[data-git-discard]")) return;
        const fp = head.getAttribute("data-toggle-diff-file");
        if (cs.diffCollapsedFiles.has(fp)) cs.diffCollapsedFiles.delete(fp);
        else cs.diffCollapsedFiles.add(fp);
        head.closest(".wb-diff-file")?.classList.toggle("collapsed");
      });
    });

    bodyEl.querySelectorAll("[data-open-diff-file]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const fp = btn.getAttribute("data-open-diff-file");
        const name = btn.getAttribute("data-open-diff-name");
        if (fp) openWorkbenchTab(chat.id, { kind: "file", path: fp, title: name || fp.split("/").pop() });
      });
    });

    // Review queue footer actions
    bodyEl.querySelector("[data-wb-diff-clear-comments]")?.addEventListener("click", () => {
      cs.diffComments = [];
      cs.diffDraftComment = null;
      renderWorkbenchShell({ forceBody: true });
      B.showToast("已清空批注队列");
    });

    bodyEl.querySelector("[data-wb-diff-send-comments]")?.addEventListener("click", () => {
      const formatted = formatReviewCommentsForChat(cs.diffComments);
      if (!formatted) return;
      const count = cs.diffComments.length;
      B.insertTextIntoChatComposer(chat.id, formatted);
      cs.diffComments = [];
      cs.diffDraftComment = null;
      cs.diffSelection = null;
      renderWorkbenchShell({ forceBody: true });
      B.showToast(`已将 ${count} 条批注填入对话框`);
    });

    // Inline comment editor bindings (if open)
    const draftTextarea = bodyEl.querySelector("[data-diff-comment-input]");
    const saveDraftComment = () => {
      const draft = cs.diffDraftComment;
      if (!draft) return;
      const text = String(draftTextarea?.value ?? draft.text ?? "").trim();
      if (!text) {
        B.showToast("请输入批注内容", true);
        draftTextarea?.focus?.();
        return;
      }
      if (draft.editingId) {
        const existing = cs.diffComments.find((c) => c.id === draft.editingId);
        if (existing) existing.comment = text;
      } else {
        const file = cs.diffData?.files?.find((f) => f.path === draft.filePath);
        const allLines = getDiffFileAllLines(file);
        const picked = allLines.slice(draft.startIdx, draft.endIdx + 1);
        cs.diffComments.push({
          id: `rc_${cs.diffCommentSeq++}`,
          filePath: draft.filePath,
          startIdx: draft.startIdx,
          endIdx: draft.endIdx,
          lineLabel: buildDiffLineRangeLabel(picked),
          snippet: buildDiffSnippet(picked),
          comment: text,
          createdAt: Date.now(),
        });
      }
      cs.diffDraftComment = null;
      cs.diffSelection = null;
      renderWorkbenchShell({ forceBody: true });
    };

    draftTextarea?.addEventListener("input", () => {
      if (cs.diffDraftComment) cs.diffDraftComment.text = draftTextarea.value;
    });
    draftTextarea?.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        saveDraftComment();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        cs.diffDraftComment = null;
        renderWorkbenchShell({ forceBody: true });
      }
    });
    if (draftTextarea) {
      setTimeout(() => {
        if (draftTextarea.isConnected) draftTextarea.focus();
      }, 20);
    }

    const diffScrollEl = bodyEl.querySelector("[data-wb-diff-scroll]");
    const syncDiffSelectionInPlace = () => {
      if (!diffScrollEl) return;
      diffScrollEl.querySelectorAll(".is-selected").forEach((el) => el.classList.remove("is-selected"));
      const s = cs.diffSelection;
      if (s && cs.diffData?.files) {
        const fIdx = cs.diffData.files.findIndex((f) => f.path === s.filePath);
        if (fIdx >= 0) {
          for (let idx = s.startIdx; idx <= s.endIdx; idx++) {
            const target = diffScrollEl.querySelector(`[data-diff-line="${fIdx}:${idx}"]`);
            if (!target) continue;
            target.classList.add("is-selected");
            if (cs.diffView === "split") {
              const prevCell = target.previousElementSibling;
              if (prevCell?.classList.contains("wb-diff-ln")) prevCell.classList.add("is-selected");
            }
          }
        }
      }
      const existingBar = diffScrollEl.querySelector(".wb-quote-bar");
      if (!s) {
        if (existingBar) existingBar.remove();
        return;
      }
      const labelText = `已选中 ${s.filePath} (${s.endIdx - s.startIdx + 1} 行)`;
      if (existingBar) {
        const span = existingBar.querySelector("span.truncate");
        if (span) span.textContent = labelText;
      } else {
        const wrap = document.createElement("div");
        wrap.innerHTML = `<div class="wb-quote-bar">
          <span class="truncate mono">${esc(labelText)}</span>
          <div style="display:flex;gap:5px;flex-shrink:0;">
            <button type="button" class="wb-btn primary" data-wb-diff-add-comment>${WB_SVG.comment}<span>添加批注</span></button>
            <button type="button" class="wb-btn" data-wb-diff-quote>${WB_SVG.quote}<span>引用到对话</span></button>
            <button type="button" class="wb-btn" data-wb-diff-clear-sel>取消</button>
          </div>
        </div>`;
        if (wrap.firstElementChild) diffScrollEl.appendChild(wrap.firstElementChild);
      }
    };

    diffScrollEl?.addEventListener("click", (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;
      if (target.closest("[data-save-diff-comment]")) {
        saveDraftComment();
        return;
      }
      if (target.closest("[data-cancel-diff-comment]")) {
        cs.diffDraftComment = null;
        renderWorkbenchShell({ forceBody: true });
        return;
      }
      const editBtn = target.closest("[data-edit-diff-comment]");
      if (editBtn) {
        const cid = editBtn.getAttribute("data-edit-diff-comment");
        const existing = cs.diffComments.find((c) => c.id === cid);
        if (existing) {
          cs.diffDraftComment = {
            filePath: existing.filePath,
            startIdx: existing.startIdx,
            endIdx: existing.endIdx,
            editingId: existing.id,
            text: existing.comment,
          };
          renderWorkbenchShell({ forceBody: true });
        }
        return;
      }
      const delBtn = target.closest("[data-del-diff-comment]");
      if (delBtn) {
        const cid = delBtn.getAttribute("data-del-diff-comment");
        cs.diffComments = cs.diffComments.filter((c) => c.id !== cid);
        if (cs.diffDraftComment?.editingId === cid) cs.diffDraftComment = null;
        renderWorkbenchShell({ forceBody: true });
        return;
      }
      if (target.closest("[data-wb-diff-clear-sel]")) {
        cs.diffSelection = null;
        syncDiffSelectionInPlace();
        return;
      }
      if (target.closest("[data-wb-diff-add-comment]")) {
        const s = cs.diffSelection;
        if (!s) return;
        cs.diffDraftComment = {
          filePath: s.filePath,
          startIdx: s.startIdx,
          endIdx: s.endIdx,
          editingId: "",
          text: "",
        };
        renderWorkbenchShell({ forceBody: true });
        return;
      }
      if (target.closest("[data-wb-diff-quote]")) {
        const s = cs.diffSelection;
        if (!s || !cs.diffData?.files) return;
        const file = cs.diffData.files.find((f) => f.path === s.filePath);
        if (!file) return;
        const allLines = getDiffFileAllLines(file);
        const picked = allLines.slice(s.startIdx, s.endIdx + 1);
        if (!picked.length) return;
        const rangeStr = buildDiffLineRangeLabel(picked);
        const snippet = buildDiffSnippet(picked);
        const block = `引用 Diff \`${file.path}${rangeStr ? `:${rangeStr}` : ""}\`:\n\`\`\`diff\n${snippet}\n\`\`\`\n`;
        B.insertTextIntoChatComposer(chat.id, block);
        cs.diffSelection = null;
        syncDiffSelectionInPlace();
        B.showToast("已将选中变更行引用到对话框");
        return;
      }
      if (target.closest(".wb-diff-comment-row")) return;
      const lineEl = target.closest("[data-diff-line]");
      if (!lineEl) return;
      const [fIdxStr, lIdxStr] = (lineEl.getAttribute("data-diff-line") || "").split(":");
      const fIdx = Number(fIdxStr);
      const lIdx = Number(lIdxStr);
      const file = cs.diffData?.files?.[fIdx];
      if (!file) return;
      if (ev.shiftKey && cs.diffSelection && cs.diffSelection.filePath === file.path) {
        const anchor = cs.diffSelection.anchorIdx;
        cs.diffSelection = {
          filePath: file.path,
          anchorIdx: anchor,
          startIdx: Math.min(anchor, lIdx),
          endIdx: Math.max(anchor, lIdx),
        };
      } else {
        cs.diffSelection = { filePath: file.path, anchorIdx: lIdx, startIdx: lIdx, endIdx: lIdx };
      }
      syncDiffSelectionInPlace();
    });
  }

  // ==================== View 3: Files Tree ====================

  function renderTreeBranchHtml(cs, cwd, relPath, depth) {
    const key = `${cwd}|${cs.filesShowHidden ? 1 : 0}|${relPath}`;
    if (cs.filesLoadingDirs.has(key)) {
      return `<div class="muted" style="padding:4px 0 4px ${12 + depth * 16}px;font-size:11.5px;">加载中...</div>`;
    }
    const entries = cs.filesDirCache.get(key);
    if (!entries) return "";
    if (!entries.length && depth === 0) {
      return '<div class="wb-empty">当前目录为空</div>';
    }
    return entries
      .map((entry) => {
        const isDir = entry.type === "dir" || entry.type === "directory";
        const expanded = isDir && cs.filesExpandedDirs.has(entry.relPath);
        const padLeft = 8 + depth * 15;
        const row = `
          <button type="button" class="wb-tree-row ${expanded ? "expanded" : ""}" style="padding-left:${padLeft}px" ${
            isDir
              ? `data-tree-dir="${esc(entry.relPath)}"`
              : `data-tree-file="${esc(entry.path)}" data-tree-name="${esc(entry.name)}"`
          } title="${esc(entry.relPath || entry.path)}">
            <span class="wb-tree-chev">${isDir ? WB_SVG.chevRight : ""}</span>
            <span class="wb-ov-item-icon">${isDir ? WB_SVG.folder : WB_SVG.files}</span>
            <span class="wb-tree-name">${esc(entry.name)}</span>
            ${!isDir && entry.size ? `<span class="wb-tree-meta">${esc(B.fmtBytes(entry.size))}</span>` : ""}
          </button>`;
        if (isDir && expanded) {
          return row + renderTreeBranchHtml(cs, cwd, entry.relPath, depth + 1);
        }
        return row;
      })
      .join("");
  }

  function renderFilesBody(chat, cs, bodyEl) {
    const cwd = getPrimaryCwd(chat, cs);
    const hasQuery = Boolean(cs.filesSearch.trim());

    let listHtml = "";
    if (hasQuery) {
      if (cs.filesSearchLoading) {
        listHtml = '<div class="wb-empty"><span class="shimmer-text">搜索文件中...</span></div>';
      } else if (!cs.filesSearchResults?.length) {
        listHtml = '<div class="wb-empty">无匹配文件</div>';
      } else {
        listHtml = `<div class="wb-tree-list">${cs.filesSearchResults
          .map(
            (f) => `
          <button type="button" class="wb-tree-row" style="padding-left:10px" data-tree-file="${esc(f.path)}" data-tree-name="${esc(f.name || f.relPath)}" title="${esc(f.relPath)}">
            <span class="wb-ov-item-icon">${WB_SVG.files}</span>
            <span class="wb-tree-name">${esc(f.relPath || f.name)}</span>
            ${f.size ? `<span class="wb-tree-meta">${esc(B.fmtBytes(f.size))}</span>` : ""}
          </button>`,
          )
          .join("")}</div>`;
      }
    } else {
      listHtml = `<div class="wb-tree-list">${renderTreeBranchHtml(cs, cwd, "", 0)}</div>`;
    }

    bodyEl.innerHTML = `
      <div class="wb-files-wrap">
        <div class="wb-subbar">
          <div class="wb-subbar-left">
            ${renderWorkspaceSwitcherHtml(cs)}
            ${!cs.workspaces || cs.workspaces.length <= 1 ? `<span class="mono muted truncate" style="max-width:220px;" title="${esc(cwd)}">${esc(B.shortDirLabel(cwd))}</span>` : ""}
          </div>
          <div class="wb-subbar-right">
            <button type="button" class="wb-btn ${cs.filesShowHidden ? "active" : ""}" data-wb-files-hidden title="切换显示隐藏/忽略文件">隐藏文件</button>
            <button type="button" class="wb-btn" data-wb-files-refresh title="刷新目录">${WB_SVG.reload}</button>
          </div>
        </div>
        <div class="wb-files-search-row">
          <input type="search" class="wb-files-search-input" data-wb-files-search value="${esc(cs.filesSearch)}" placeholder="按文件名模糊检索..." />
        </div>
        <div class="wb-scroll" data-wb-files-scroll>${listHtml}</div>
      </div>`;

    bodyEl.querySelector("[data-wb-ws-select]")?.addEventListener("change", (ev) => {
      cs.selectedCwd = ev.target.value;
      cs.filesExpandedDirs = new Set([""]);
      cs.filesDirCache.clear();
      cs.filesSearchResults = null;
      void loadDirEntries(chat.id, "", { force: true });
    });

    bodyEl.querySelector("[data-wb-files-hidden]")?.addEventListener("click", () => {
      cs.filesShowHidden = !cs.filesShowHidden;
      cs.filesDirCache.clear();
      void loadDirEntries(chat.id, "", { force: true });
    });

    bodyEl.querySelector("[data-wb-files-refresh]")?.addEventListener("click", () => {
      cs.filesDirCache.clear();
      void loadDirEntries(chat.id, "", { force: true });
    });

    let searchTimer = null;
    const searchInput = bodyEl.querySelector("[data-wb-files-search]");
    searchInput?.addEventListener("input", () => {
      cs.filesSearch = searchInput.value;
      clearTimeout(searchTimer);
      const q = cs.filesSearch.trim();
      if (!q) {
        cs.filesSearchResults = null;
        cs.filesSearchLoading = false;
        renderWorkbenchShell({ forceBody: true });
        return;
      }
      cs.filesSearchLoading = true;
      searchTimer = setTimeout(async () => {
        try {
          const qs = new URLSearchParams({ q, showHidden: cs.filesShowHidden ? "1" : "0" });
          if (cwd) qs.set("cwd", cwd);
          const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/files/search?${qs.toString()}`);
          if (cs.filesSearch.trim() !== q) return;
          cs.filesSearchResults = res.results?.files || [];
        } catch {
          cs.filesSearchResults = [];
        } finally {
          cs.filesSearchLoading = false;
          if (!isVisibleWorkbenchForChat(chat.id)) return;
          renderWorkbenchShell({ forceBody: true });
          const nextIn = queryChatSlot(chat.id, "[data-wb-files-search]");
          if (nextIn) {
            nextIn.focus();
            try {
              nextIn.setSelectionRange(nextIn.value.length, nextIn.value.length);
            } catch {}
          }
        }
      }, 180);
    });

    bodyEl.querySelectorAll("[data-tree-dir]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rel = btn.getAttribute("data-tree-dir");
        if (cs.filesExpandedDirs.has(rel)) {
          cs.filesExpandedDirs.delete(rel);
          renderWorkbenchShell({ forceBody: true });
        } else {
          cs.filesExpandedDirs.add(rel);
          void loadDirEntries(chat.id, rel);
          renderWorkbenchShell({ forceBody: true });
        }
      });
    });

    bodyEl.querySelectorAll("[data-tree-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const fp = btn.getAttribute("data-tree-file");
        const name = btn.getAttribute("data-tree-name");
        if (fp) openWorkbenchTab(chat.id, { kind: "file", path: fp, title: name || fp.split("/").pop() });
      });
    });
  }

  // ==================== View 4: File Multi-Format Preview + Zero-Dep Highlighter ====================

  const SYNTAX_KW = new Set([
    "const", "let", "var", "function", "return", "if", "else", "for", "while", "switch", "case", "break", "continue",
    "try", "catch", "finally", "throw", "new", "class", "extends", "import", "export", "from", "default", "async",
    "await", "typeof", "instanceof", "in", "of", "true", "false", "null", "undefined", "void", "interface", "type",
    "enum", "public", "private", "protected", "static", "readonly", "def", "elif", "pass", "lambda", "with", "as",
    "yield", "None", "True", "False", "func", "package", "struct", "defer", "go", "chan", "select", "fn", "pub",
    "mut", "impl", "trait", "match", "use", "mod", "SELECT", "FROM", "WHERE", "JOIN", "ORDER", "GROUP", "BY",
    "INSERT", "UPDATE", "DELETE", "CREATE", "TABLE", "guard", "actor", "protocol", "override",
  ]);

  function highlightCodeLine(line, lang = "") {
    if (!line) return "";
    if (line.length > 600) return esc(line);
    const l = String(lang || "").toLowerCase();
    const isHashComment = ["py", "python", "sh", "bash", "zsh", "yml", "yaml", "toml", "rb"].includes(l);

    let out = "";
    let i = 0;
    const n = line.length;
    while (i < n) {
      const ch = line[i];
      // Line comment
      if ((ch === "/" && line[i + 1] === "/") || (isHashComment && ch === "#")) {
        out += `<span class="tok-cm">${esc(line.slice(i))}</span>`;
        break;
      }
      // Block comment start on line
      if (ch === "/" && line[i + 1] === "*") {
        const end = line.indexOf("*/", i + 2);
        if (end >= 0) {
          out += `<span class="tok-cm">${esc(line.slice(i, end + 2))}</span>`;
          i = end + 2;
          continue;
        }
        out += `<span class="tok-cm">${esc(line.slice(i))}</span>`;
        break;
      }
      // String literals
      if (ch === '"' || ch === "'" || ch === "`") {
        let j = i + 1;
        while (j < n) {
          if (line[j] === "\\") {
            j += 2;
            continue;
          }
          if (line[j] === ch) {
            j++;
            break;
          }
          j++;
        }
        const token = line.slice(i, j);
        // JSON key highlight
        const isJsonKey = l === "json" && ch === '"' && /^\s*:/.test(line.slice(j));
        out += `<span class="${isJsonKey ? "tok-key" : "tok-str"}">${esc(token)}</span>`;
        i = j;
        continue;
      }
      // Number
      if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
        let j = i + 1;
        while (j < n && /[0-9a-fA-FxX._]/.test(line[j])) j++;
        out += `<span class="tok-num">${esc(line.slice(i, j))}</span>`;
        i = j;
        continue;
      }
      // Identifier / Keyword
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_$]/.test(line[j])) j++;
        const word = line.slice(i, j);
        if (SYNTAX_KW.has(word)) {
          out += `<span class="tok-kw">${esc(word)}</span>`;
        } else if (/^[A-Z][A-Za-z0-9_]+$/.test(word) && word.length > 1) {
          out += `<span class="tok-type">${esc(word)}</span>`;
        } else {
          out += esc(word);
        }
        i = j;
        continue;
      }
      out += esc(ch);
      i++;
    }
    return out;
  }

  function extractMarkdownHeadings(md) {
    const headings = [];
    let inFence = false;
    for (const line of String(md || "").split(/\r?\n/)) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const m = line.match(/^(#{1,4})\s+(.+)$/);
      if (m) {
        headings.push({ level: m[1].length, text: m[2].replace(/[*_`]/g, "").trim() });
      }
    }
    return headings;
  }

  function renderCodeTableHtml(content, lang, selStart, selEnd, cacheEntry = null) {
    const raw = String(content || "");
    const normLang = String(lang || "");
    if (
      cacheEntry &&
      cacheEntry._highlightedRaw === raw &&
      cacheEntry._highlightedLang === normLang &&
      cacheEntry._highlightedHtml
    ) {
      return cacheEntry._highlightedHtml;
    }
    const lines = raw.split(/\r?\n/);
    const CHUNK_SIZE = 200;
    const tbodies = [];
    for (let start = 0; start < lines.length; start += CHUNK_SIZE) {
      const end = Math.min(lines.length, start + CHUNK_SIZE);
      const rows = [];
      for (let i = start; i < end; i++) {
        const ln = i + 1;
        rows.push(
          `<tr class="wb-code-row" data-code-ln="${ln}"><td class="wb-code-ln">${ln}</td><td class="wb-code-text">${highlightCodeLine(lines[i], normLang)}</td></tr>`,
        );
      }
      tbodies.push(`<tbody class="wb-code-chunk">${rows.join("")}</tbody>`);
    }
    const tableHtml = `<table class="wb-code-table">${tbodies.join("")}</table>`;
    if (cacheEntry) {
      cacheEntry._highlightedRaw = raw;
      cacheEntry._highlightedLang = normLang;
      cacheEntry._highlightedHtml = tableHtml;
    }
    return tableHtml;
  }

  function renderDirectoryFilePreview(chat, cs, tab, entry, file, fp, bodyEl) {
    const rootPath = file.path || fp;
    const dirName = tab.title || file.name || pathBaseName(rootPath) || "目录";
    const showHidden = Boolean(entry.dirShowHidden);
    if (!(entry.dirExpandedDirs instanceof Set)) entry.dirExpandedDirs = new Set();
    if (!(entry.dirChildrenCache instanceof Map)) entry.dirChildrenCache = new Map();
    const rootEntries = Array.isArray(file.entries) ? file.entries : [];
    const totalEntries = Number.isFinite(file.totalEntries) ? file.totalEntries : rootEntries.length;
    const dirCount = Number.isFinite(file.dirCount) ? file.dirCount : rootEntries.filter((e) => e.type === "dir" || e.type === "directory").length;
    const fileCount = Number.isFinite(file.fileCount) ? file.fileCount : rootEntries.length - dirCount;
    const countParts = [];
    if (dirCount > 0) countParts.push(`${dirCount} 个目录`);
    if (fileCount > 0) countParts.push(`${fileCount} 个文件`);
    const countLabel = totalEntries === 0 ? "空目录" : countParts.join(" · ") || `${totalEntries} 项`;
    const truncNotice = file.truncated
      ? `<div class="wb-diff-summary-bar"><span>仅显示前 ${rootEntries.length} 项（共 ${totalEntries} 项）</span></div>`
      : "";

    const renderBranch = (items, depth, qLow) => {
      let html = "";
      for (const item of items) {
        const isDir = item.type === "dir" || item.type === "directory";
        const rel = item.relPath || item.name || "";
        const selfMatch = !qLow || `${item.name || ""} ${rel}`.toLowerCase().includes(qLow);
        const childRec = isDir ? entry.dirChildrenCache.get(rel) : null;
        const expanded = isDir && entry.dirExpandedDirs.has(rel);
        let childHtml = "";
        if (isDir && childRec?.entries?.length && (expanded || qLow)) {
          childHtml = renderBranch(childRec.entries, depth + 1, qLow);
        }
        if (qLow && !selfMatch && !childHtml) continue;
        const attrs = isDir
          ? `data-wb-dir-toggle="${esc(rel)}"`
          : `data-wb-dir-file="${esc(item.path)}" data-wb-dir-name="${esc(item.name || pathBaseName(item.path))}"`;
        html += `<button type="button" class="wb-tree-row ${expanded || (qLow && childHtml) ? "expanded" : ""}" style="padding-left:${8 + depth * 15}px" ${attrs} title="${esc(rel || item.path)}"><span class="wb-tree-chev">${isDir ? WB_SVG.chevRight : ""}</span><span class="wb-ov-item-icon">${isDir ? WB_SVG.folder : WB_SVG.files}</span><span class="wb-tree-name">${esc(item.name)}</span>${!isDir && item.size ? `<span class="wb-tree-meta">${esc(B.fmtBytes(item.size))}</span>` : ""}</button>`;
        if (isDir && (expanded || (qLow && childHtml))) {
          if (childRec?.loading) html += `<div class="wb-dir-empty-row" style="padding-left:${28 + depth * 15}px">加载中...</div>`;
          else if (childRec?.error) html += `<div class="wb-dir-err-row" style="padding-left:${28 + depth * 15}px"><span class="truncate">${esc(childRec.error)}</span><button type="button" class="wb-btn" data-wb-dir-retry="${esc(rel)}">重试</button></div>`;
          else if (childRec?.entries && !childRec.entries.length && !qLow) html += `<div class="wb-dir-empty-row" style="padding-left:${28 + depth * 15}px">空目录</div>`;
          else html += childHtml;
        }
      }
      return html;
    };

    const buildListHtml = () => {
      if (!rootEntries.length) return '<div class="wb-empty">当前目录为空</div>';
      const qLow = String(entry.dirFilter || "").trim().toLowerCase();
      const inner = renderBranch(rootEntries, 0, qLow);
      return inner ? `<div class="wb-tree-list">${inner}</div>` : '<div class="wb-empty">无匹配项</div>';
    };

    bodyEl.innerHTML = `
      <div class="wb-files-wrap" data-wb-dir-preview>
        <div class="wb-subbar">
          <div class="wb-subbar-left" style="flex:1;min-width:0;">
            <span class="wb-dir-head-icon" aria-hidden="true">${WB_SVG.folder}</span>
            <span class="truncate" title="${esc(rootPath)}" style="font-size:12px;font-weight:500;color:var(--text);">${esc(dirName)}</span>
            <span class="wb-dir-meta-tag">${esc(countLabel)}</span>
          </div>
          <div class="wb-subbar-right">
            <button type="button" class="wb-btn ${showHidden ? "active" : ""}" data-wb-dir-hidden title="切换显示隐藏/忽略文件">隐藏文件</button>
            <button type="button" class="wb-btn" data-wb-dir-refresh title="刷新目录">${WB_SVG.reload}</button>
            <button type="button" class="wb-btn" data-wb-copy-path title="复制绝对路径">${WB_SVG.copy}<span>路径</span></button>
            ${
              isLocalHost()
                ? `<button type="button" class="wb-btn" data-wb-reveal-finder title="在访达中显示">访达</button>
            <button type="button" class="wb-btn" data-wb-open-default title="用默认应用打开">打开</button>`
                : ""
            }
          </div>
        </div>
        <div class="wb-dir-pathbar mono truncate" title="${esc(rootPath)}">${esc(rootPath)}</div>
        <div class="wb-files-search-row">
          <input type="search" class="wb-files-search-input" data-wb-dir-filter value="${esc(entry.dirFilter || "")}" placeholder="过滤当前目录项..." />
        </div>
        ${truncNotice}
        <div class="wb-scroll" data-wb-dir-scroll><div data-wb-dir-list>${buildListHtml()}</div></div>
      </div>`;

    const listEl = bodyEl.querySelector("[data-wb-dir-list]");
    const updateListInPlace = () => {
      if (listEl && cs.fileCache.get(fp) === entry) listEl.innerHTML = buildListHtml();
    };
    const fetchSubdir = async (rel) => {
      entry.dirChildrenCache.set(rel, { loading: true, entries: null, error: "" });
      updateListInPlace();
      try {
        const qs = new URLSearchParams({ cwd: rootPath, path: rel, showHidden: showHidden ? "1" : "0" });
        const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/files/tree?${qs.toString()}`);
        if (cs.fileCache.get(fp) !== entry) return;
        entry.dirChildrenCache.set(rel, { loading: false, entries: res.tree?.entries || [], error: "" });
      } catch (err) {
        if (cs.fileCache.get(fp) !== entry) return;
        entry.dirChildrenCache.set(rel, { loading: false, entries: null, error: err.message || "读取目录失败" });
      }
      updateListInPlace();
    };

    bodyEl.querySelector("[data-wb-dir-hidden]")?.addEventListener("click", () => {
      void loadFileContent(chat.id, fp, { force: true, showHidden: !showHidden });
    });
    bodyEl.querySelector("[data-wb-dir-refresh]")?.addEventListener("click", () => {
      void loadFileContent(chat.id, fp, { force: true, showHidden });
    });
    bodyEl.querySelector("[data-wb-copy-path]")?.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(rootPath); B.showToast("已复制目录路径"); } catch { B.showToast(rootPath); }
    });
    const openNativePath = async (reveal) => {
      try {
        await B.api(`/api/chats/${encodeURIComponent(chat.id)}/files/open`, { method: "POST", body: JSON.stringify({ path: rootPath, reveal }) });
        B.showToast(reveal ? "已在访达中显示" : "已用默认应用打开");
      } catch (err) { B.showToast(err.message, true); }
    };
    bodyEl.querySelector("[data-wb-reveal-finder]")?.addEventListener("click", () => void openNativePath(true));
    bodyEl.querySelector("[data-wb-open-default]")?.addEventListener("click", () => void openNativePath(false));
    bodyEl.querySelector("[data-wb-dir-filter]")?.addEventListener("input", (ev) => {
      entry.dirFilter = ev.currentTarget.value;
      updateListInPlace();
    });
    listEl?.addEventListener("click", (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;
      const retryBtn = target.closest("[data-wb-dir-retry]");
      if (retryBtn) {
        const rel = retryBtn.getAttribute("data-wb-dir-retry") || "";
        void fetchSubdir(rel);
        return;
      }
      const dirBtn = target.closest("[data-wb-dir-toggle]");
      if (dirBtn) {
        const rel = dirBtn.getAttribute("data-wb-dir-toggle") || "";
        if (entry.dirExpandedDirs.has(rel)) {
          entry.dirExpandedDirs.delete(rel);
          updateListInPlace();
        } else {
          entry.dirExpandedDirs.add(rel);
          const cached = entry.dirChildrenCache.get(rel);
          if (cached?.entries) updateListInPlace();
          else void fetchSubdir(rel);
        }
        return;
      }
      const fileBtn = target.closest("[data-wb-dir-file]");
      if (fileBtn) {
        const childPath = fileBtn.getAttribute("data-wb-dir-file");
        const childName = fileBtn.getAttribute("data-wb-dir-name");
        if (childPath) openWorkbenchTab(chat.id, { kind: "file", path: childPath, title: childName || pathBaseName(childPath) });
      }
    });
  }

  function renderFilePreviewBody(chat, cs, tab, bodyEl) {
    const fp = tab.path;
    const entry = cs.fileCache.get(fp);
    if (!entry || (entry.loading && !(entry.data?.kind === "directory"))) {
      bodyEl.innerHTML = '<div class="wb-empty"><span class="shimmer-text">加载文件内容中...</span></div>';
      if (!entry) void loadFileContent(chat.id, fp);
      return;
    }
    if (entry.error || !entry.data) {
      bodyEl.innerHTML = `<div class="wb-empty" style="color:var(--red-fg)"><span>${esc(entry.error || "无法读取文件")}</span><button type="button" class="wb-btn" data-wb-file-reload>重试</button></div>`;
      bodyEl.querySelector("[data-wb-file-reload]")?.addEventListener("click", () => void loadFileContent(chat.id, fp, { force: true }));
      return;
    }

    const file = entry.data;
    if (file.kind === "directory") {
      renderDirectoryFilePreview(chat, cs, tab, entry, file, fp, bodyEl);
      return;
    }
    const ext = String(file.ext || "").toLowerCase().replace(/^\./, "");
    const kind = file.kind || (ext === "md" || ext === "mdx" ? "markdown" : "code");
    const isMd = kind === "markdown" || ext === "md" || ext === "mdx";
    const isHtml = kind === "html" || ext === "html" || ext === "htm";
    const isJson = kind === "json" || ext === "json";
    const isSvg = ext === "svg" || String(file.mimeType || "").toLowerCase() === "image/svg+xml";
    const isImg = !isSvg && (kind === "image" || String(file.mimeType || "").startsWith("image/"));
    const isVideo = kind === "video" || String(file.mimeType || "").startsWith("video/");
    const isPdf = kind === "pdf" || file.mimeType === "application/pdf" || ext === "pdf";
    const rawUrl = file.rawUrl || `/api/chats/${encodeURIComponent(chat.id)}/files/raw?path=${encodeURIComponent(file.path || fp)}`;

    if (!entry.svgMode) entry.svgMode = "preview";
    if (!Number.isFinite(entry.svgZoom)) entry.svgZoom = 1;
    if (!entry.svgBg) entry.svgBg = "checker";
    if (!Array.isArray(entry.mdAnnotations)) entry.mdAnnotations = [];

    let mainContent = "";
    let showQuoteBar = false;
    let activeCodeText = file.content || "";

    if (isSvg && entry.svgMode === "preview") {
      const zoomPct = Math.round(entry.svgZoom * 100);
      mainContent = `
        <div class="wb-svg-toolbar">
          <div class="wb-svg-zoom-group">
            <button type="button" class="wb-btn" data-wb-svg-zoom="out" title="缩小">${WB_SVG.zoomOut}</button>
            <button type="button" class="wb-btn mono" data-wb-svg-zoom="reset" title="重置为 100%">${zoomPct}%</button>
            <button type="button" class="wb-btn" data-wb-svg-zoom="in" title="放大">${WB_SVG.zoomIn}</button>
          </div>
          <div class="wb-svg-bg-group">
            <div class="t3-seg">
              <button type="button" class="t3-seg-btn ${entry.svgBg === "checker" ? "active" : ""}" data-wb-svg-bg="checker">棋盘</button>
              <button type="button" class="t3-seg-btn ${entry.svgBg === "light" ? "active" : ""}" data-wb-svg-bg="light">浅底</button>
              <button type="button" class="t3-seg-btn ${entry.svgBg === "dark" ? "active" : ""}" data-wb-svg-bg="dark">深底</button>
            </div>
            <button type="button" class="wb-btn primary" data-wb-attach-file>加入对话框附件</button>
          </div>
        </div>
        <div class="wb-svg-stage bg-${esc(entry.svgBg)}" data-wb-svg-stage>
          <div class="wb-svg-canvas" style="transform:scale(${entry.svgZoom.toFixed(2)});">
            <img src="${esc(rawUrl)}" alt="${esc(file.name)}" class="wb-svg-img" />
          </div>
        </div>`;
    } else if (isSvg && entry.svgMode === "source") {
      const svgText = file.content || entry.svgSource || "";
      if (!svgText && entry.svgSource === null && !entry.svgSourceLoading) {
        entry.svgSourceLoading = true;
        void fetch(rawUrl, { credentials: "same-origin" })
          .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
          .then((txt) => {
            entry.svgSource = txt;
            entry.svgSourceLoading = false;
            rerenderIfActiveFile(chat.id, fp);
          })
          .catch(() => {
            entry.svgSource = "";
            entry.svgSourceLoading = false;
            rerenderIfActiveFile(chat.id, fp);
          });
      }
      if (entry.svgSourceLoading) {
        mainContent = '<div class="wb-empty"><span class="shimmer-text">正在加载 SVG 源码...</span></div>';
      } else {
        activeCodeText = svgText;
        showQuoteBar = entry.selStart !== null && entry.selEnd !== null;
        mainContent = `
          <div class="wb-scroll" style="padding:0;" data-wb-file-scroll>
            ${renderCodeTableHtml(svgText, "xml", entry.selStart, entry.selEnd, entry)}
            ${
              showQuoteBar
                ? `<div class="wb-quote-bar">
                     <span class="truncate mono">已选中 ${esc(file.name)} L${entry.selStart}${entry.selEnd !== entry.selStart ? `-L${entry.selEnd}` : ""}</span>
                     <div style="display:flex;gap:5px;flex-shrink:0;">
                       <button type="button" class="wb-btn primary" data-wb-file-quote>${WB_SVG.quote}<span>引用到对话</span></button>
                       <button type="button" class="wb-btn" data-wb-file-clear-sel>取消</button>
                     </div>
                   </div>`
                : ""
            }
          </div>`;
      }
    } else if (isImg) {
      mainContent = `
        <div class="wb-media-stage">
          <img src="${esc(rawUrl)}" alt="${esc(file.name)}" data-preview-img="${esc(rawUrl)}" data-preview-name="${esc(file.name)}" />
          <div style="display:flex;gap:8px;align-items:center;">
            <span class="muted mono">${esc(file.name)} · ${esc(B.fmtBytes(file.size))}</span>
            <button type="button" class="wb-btn primary" data-wb-attach-file>加入对话框附件</button>
          </div>
        </div>`;
    } else if (isVideo) {
      mainContent = `
        <div class="wb-media-stage">
          <video controls src="${esc(rawUrl)}"></video>
          <span class="muted mono">${esc(file.name)} · ${esc(B.fmtBytes(file.size))}</span>
        </div>`;
    } else if (isPdf) {
      mainContent = `
        <div class="wb-media-stage" style="padding:8px;">
          <embed type="application/pdf" src="${esc(rawUrl)}" />
        </div>`;
    } else if (kind === "binary") {
      mainContent = `<div class="wb-empty"><span>二进制文件（${esc(B.fmtBytes(file.size))}），不支持文本预览</span>${isLocalHost() ? '<button type="button" class="wb-btn" data-wb-open-default>用系统默认应用打开</button>' : ""}</div>`;
    } else if (isMd && entry.mdMode === "rendered") {
      const headings = extractMarkdownHeadings(file.content);
      const tocHtml = headings.length >= 2
        ? `<details class="wb-md-toc" open>
             <summary>目录大纲 (${headings.length})</summary>
             <div class="wb-md-toc-list">
               ${headings
                 .map(
                   (h, idx) =>
                     `<button type="button" class="wb-md-toc-item" data-toc-text="${esc(h.text)}" data-toc-idx="${idx}" style="padding-left:${(h.level - 1) * 12 + 4}px">${esc(h.text)}</button>`,
                 )
                 .join("")}
             </div>
           </details>`
        : "";
      const mdAnns = entry.mdAnnotations || [];
      const mdAnnsHtml = mdAnns.length
        ? `<div class="wb-md-ann-panel" data-wb-md-ann-panel>
             <div class="wb-md-ann-list">
               ${mdAnns
                 .map(
                   (a, idx) => `<div class="wb-md-ann-item">
                     <div class="wb-md-ann-quote">${idx + 1}. "${esc(a.quote.length > 90 ? `${a.quote.slice(0, 90)}…` : a.quote)}"</div>
                     <div class="wb-md-ann-note">${esc(a.comment)}</div>
                     <button type="button" class="wb-btn danger" style="height:20px;padding:0 6px;font-size:10.4px;" data-wb-md-del-ann="${esc(a.id)}">删除</button>
                   </div>`,
                 )
                 .join("")}
             </div>
             <div class="wb-review-queue-bar">
               <span class="wb-review-queue-info">${WB_SVG.comment}<span>已划词批注 <strong>${mdAnns.length}</strong> 处</span></span>
               <div class="wb-review-queue-actions">
                 <button type="button" class="wb-btn" data-wb-md-clear-anns>清空</button>
                 <button type="button" class="wb-btn primary" data-wb-md-send-anns>将 ${mdAnns.length} 条批注发给对话</button>
               </div>
             </div>
           </div>`
        : "";
      const mdFilePath = String(file.path || fp || "");
      const mdSlash = mdFilePath.lastIndexOf("/");
      const mdBaseDir = mdSlash > 0 ? mdFilePath.slice(0, mdSlash) : mdSlash === 0 ? "/" : "";
      mainContent = `
        <div class="wb-scroll" data-wb-file-scroll>
          <div class="wb-md-wrap">
            ${tocHtml}
            <div class="prose" data-wb-md-prose>${B.renderSafeMarkdown(file.content || "", { chatId: chat.id, baseDir: mdBaseDir })}</div>
          </div>
          <div class="wb-md-sel-bar hidden" data-wb-md-sel-bar>
            <div class="wb-md-sel-head">
              <span class="truncate" data-wb-md-sel-preview></span>
              <div style="display:flex;gap:5px;flex-shrink:0;">
                <button type="button" class="wb-btn primary" data-wb-md-open-note>${WB_SVG.comment}<span>划词批注</span></button>
                <button type="button" class="wb-btn" data-wb-md-quote-sel>${WB_SVG.quote}<span>直接引用</span></button>
                <button type="button" class="wb-btn" data-wb-md-cancel-sel>取消</button>
              </div>
            </div>
            <div class="wb-md-sel-editor hidden" data-wb-md-sel-editor>
              <textarea class="wb-diff-comment-textarea" data-wb-md-note-input rows="2" placeholder="输入批注意见…"></textarea>
              <div class="wb-diff-comment-editor-foot">
                <button type="button" class="wb-btn" data-wb-md-note-cancel>取消</button>
                <button type="button" class="wb-btn" data-wb-md-note-add>加入批注队列</button>
                <button type="button" class="wb-btn primary" data-wb-md-note-send-now>直接发给对话</button>
              </div>
            </div>
          </div>
        </div>
        ${mdAnnsHtml}`;
    } else if (isHtml && entry.htmlMode === "preview") {
      mainContent = `
        <div class="wb-media-stage" style="padding:8px;">
          <iframe class="wb-html-preview" sandbox="allow-scripts" srcdoc="${esc(file.content || "")}"></iframe>
        </div>`;
    } else {
      let textContent = file.content || "";
      if (isJson) {
        try {
          textContent = JSON.stringify(JSON.parse(textContent), null, 2);
        } catch {}
      }
      activeCodeText = textContent;
      showQuoteBar = entry.selStart !== null && entry.selEnd !== null;
      const truncNotice = file.truncated
        ? '<div class="wb-diff-summary-bar"><span>文件较大，已安全截断前段内容显示</span></div>'
        : "";
      mainContent = `
        ${truncNotice}
        <div class="wb-scroll" style="padding:0;" data-wb-file-scroll>
          ${renderCodeTableHtml(textContent, file.language || ext, entry.selStart, entry.selEnd, entry)}
          ${
            showQuoteBar
              ? `<div class="wb-quote-bar">
                   <span class="truncate mono">已选中 ${esc(file.name)} L${entry.selStart}${entry.selEnd !== entry.selStart ? `-L${entry.selEnd}` : ""}</span>
                   <div style="display:flex;gap:5px;flex-shrink:0;">
                     <button type="button" class="wb-btn primary" data-wb-file-quote>${WB_SVG.quote}<span>引用到对话</span></button>
                     <button type="button" class="wb-btn" data-wb-file-clear-sel>取消</button>
                   </div>
                 </div>`
              : ""
          }
        </div>`;
    }

    bodyEl.innerHTML = `
      <div class="wb-file-view">
        <div class="wb-subbar">
          <div class="wb-subbar-left" style="flex:1;min-width:0;">
            <span class="mono truncate" title="${esc(file.path || fp)}" style="font-size:11.6px;color:var(--text);">${esc(file.name || fp.split("/").pop())}</span>
            ${file.lineCount ? `<span class="muted mono" style="font-size:10.5px;">${file.lineCount} 行</span>` : ""}
          </div>
          <div class="wb-subbar-right">
            ${
              isMd
                ? `<div class="t3-seg">
                     <button type="button" class="t3-seg-btn ${entry.mdMode === "rendered" ? "active" : ""}" data-wb-md-mode="rendered">渲染</button>
                     <button type="button" class="t3-seg-btn ${entry.mdMode === "raw" ? "active" : ""}" data-wb-md-mode="raw">源码</button>
                   </div>`
                : ""
            }
            ${
              isHtml
                ? `<div class="t3-seg">
                     <button type="button" class="t3-seg-btn ${entry.htmlMode === "preview" ? "active" : ""}" data-wb-html-mode="preview">预览</button>
                     <button type="button" class="t3-seg-btn ${entry.htmlMode === "source" ? "active" : ""}" data-wb-html-mode="source">源码</button>
                   </div>`
                : ""
            }
            ${
              isSvg
                ? `<div class="t3-seg">
                     <button type="button" class="t3-seg-btn ${entry.svgMode === "preview" ? "active" : ""}" data-wb-svg-mode="preview">预览</button>
                     <button type="button" class="t3-seg-btn ${entry.svgMode === "source" ? "active" : ""}" data-wb-svg-mode="source">源码</button>
                   </div>`
                : ""
            }
            <button type="button" class="wb-btn" data-wb-copy-path title="复制绝对路径">${WB_SVG.copy}<span>路径</span></button>
            ${
              isLocalHost()
                ? `<button type="button" class="wb-btn" data-wb-reveal-finder title="在访达中显示">访达</button>
            <button type="button" class="wb-btn" data-wb-open-default title="用默认应用打开">打开</button>`
                : ""
            }
          </div>
        </div>
        ${mainContent}
      </div>`;

    bodyEl.querySelectorAll("[data-wb-md-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        entry.mdMode = btn.getAttribute("data-wb-md-mode");
        renderWorkbenchShell({ forceBody: true });
      });
    });

    bodyEl.querySelectorAll("[data-wb-html-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        entry.htmlMode = btn.getAttribute("data-wb-html-mode");
        renderWorkbenchShell({ forceBody: true });
      });
    });

    bodyEl.querySelectorAll("[data-wb-svg-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        entry.svgMode = btn.getAttribute("data-wb-svg-mode");
        entry.selAnchor = entry.selStart = entry.selEnd = null;
        renderWorkbenchShell({ forceBody: true });
      });
    });

    bodyEl.querySelectorAll("[data-wb-svg-zoom]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const dir = btn.getAttribute("data-wb-svg-zoom");
        if (dir === "in") entry.svgZoom = Math.min(4, Number((entry.svgZoom + 0.25).toFixed(2)));
        else if (dir === "out") entry.svgZoom = Math.max(0.25, Number((entry.svgZoom - 0.25).toFixed(2)));
        else entry.svgZoom = 1;
        renderWorkbenchShell({ forceBody: true });
      });
    });

    bodyEl.querySelectorAll("[data-wb-svg-bg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        entry.svgBg = btn.getAttribute("data-wb-svg-bg") || "checker";
        renderWorkbenchShell({ forceBody: true });
      });
    });

    bodyEl.querySelector("[data-wb-svg-stage]")?.addEventListener(
      "wheel",
      (ev) => {
        if (!ev.ctrlKey && !ev.metaKey) return;
        ev.preventDefault();
        const delta = ev.deltaY < 0 ? 0.15 : -0.15;
        entry.svgZoom = Math.max(0.25, Math.min(4, Number((entry.svgZoom + delta).toFixed(2))));
        const canvas = bodyEl.querySelector(".wb-svg-canvas");
        const pctBtn = bodyEl.querySelector('[data-wb-svg-zoom="reset"]');
        if (canvas) canvas.style.transform = `scale(${entry.svgZoom.toFixed(2)})`;
        if (pctBtn) pctBtn.textContent = `${Math.round(entry.svgZoom * 100)}%`;
      },
      { passive: false },
    );

    bodyEl.querySelector("[data-wb-copy-path]")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(file.path || fp);
        B.showToast("已复制文件路径");
      } catch {
        B.showToast(file.path || fp);
      }
    });

    const openNativePath = async (reveal) => {
      try {
        await B.api(`/api/chats/${encodeURIComponent(chat.id)}/files/open`, {
          method: "POST",
          body: JSON.stringify({ path: file.path || fp, reveal }),
        });
        B.showToast(reveal ? "已在访达中显示" : "已用默认应用打开");
      } catch (err) {
        B.showToast(err.message, true);
      }
    };
    bodyEl.querySelector("[data-wb-reveal-finder]")?.addEventListener("click", () => void openNativePath(true));
    bodyEl.querySelector("[data-wb-open-default]")?.addEventListener("click", () => void openNativePath(false));

    bodyEl.querySelector("[data-preview-img]")?.addEventListener("click", (ev) => {
      const img = ev.currentTarget;
      B.openImageLightbox(img.getAttribute("data-preview-img"), img.getAttribute("data-preview-name"), { triggerEl: img });
    });

    bodyEl.querySelector("[data-wb-attach-file]")?.addEventListener("click", async () => {
      await attachFileToChatComposer(chat.id, file.path || fp, rawUrl, file.name, isImg || isSvg ? "image" : "file");
    });

    bodyEl.querySelectorAll("[data-toc-text]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetText = btn.getAttribute("data-toc-text") || "";
        const prose = bodyEl.querySelector("[data-wb-md-prose]");
        if (!prose) return;
        const nodes = [...prose.querySelectorAll("p > strong, h1, h2, h3, h4")];
        const hit = nodes.find((el) => el.textContent.trim().includes(targetText));
        if (hit) hit.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });

    const mdProse = bodyEl.querySelector("[data-wb-md-prose]");
    if (mdProse) {
      // Auto-hydrate offline Mermaid diagrams inside rendered Markdown
      try {
        window.WorkbenchMermaidLite?.hydrateContainer?.(mdProse);
      } catch {}
      B.bindImagePreviewClicks?.(mdProse);

      mdProse.querySelectorAll("[data-wb-open-file]").forEach((el) => {
        el.addEventListener("click", (ev) => {
          ev.preventDefault();
          const p = el.getAttribute("data-wb-open-file");
          if (p) openFileFromChat(chat.id, p);
        });
      });
      mdProse.querySelectorAll("[data-wb-open-url]").forEach((el) => {
        el.addEventListener("click", (ev) => {
          if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
          const u = el.getAttribute("data-wb-open-url") || el.getAttribute("href");
          if (!u) return;
          ev.preventDefault();
          openUrlFromChat(chat.id, u);
        });
      });

      // Markdown / Plan text-selection annotation bar
      const selBar = bodyEl.querySelector("[data-wb-md-sel-bar]");
      const selPreview = bodyEl.querySelector("[data-wb-md-sel-preview]");
      const selEditor = bodyEl.querySelector("[data-wb-md-sel-editor]");
      const noteInput = bodyEl.querySelector("[data-wb-md-note-input]");

      const syncMdSelectionBar = () => {
        if (!selBar || !selPreview) return;
        const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
        if (!mdProse.contains(sel.anchorNode) && !mdProse.contains(sel.focusNode)) return;
        const picked = String(sel.toString() || "").trim().slice(0, 1200);
        if (!picked) return;
        entry.mdSelectionText = picked;
        const shortText = picked.replace(/\s+/g, " ").slice(0, 48);
        selPreview.textContent = `已选片段: "${shortText}${picked.length > 48 ? "…" : ""}"`;
        selBar.classList.remove("hidden");
      };

      mdProse.addEventListener("mouseup", () => setTimeout(syncMdSelectionBar, 10));
      mdProse.addEventListener("keyup", () => setTimeout(syncMdSelectionBar, 10));

      const clearMdSelectionBar = () => {
        entry.mdSelectionText = "";
        entry.mdDraftOpen = false;
        entry.mdDraftText = "";
        selBar?.classList.add("hidden");
        selEditor?.classList.add("hidden");
        if (noteInput) noteInput.value = "";
      };

      bodyEl.querySelector("[data-wb-md-open-note]")?.addEventListener("click", () => {
        if (!entry.mdSelectionText) return;
        entry.mdDraftOpen = true;
        selEditor?.classList.remove("hidden");
        setTimeout(() => noteInput?.focus?.(), 15);
      });

      bodyEl.querySelector("[data-wb-md-quote-sel]")?.addEventListener("click", () => {
        if (!entry.mdSelectionText) return;
        const quoted = entry.mdSelectionText
          .split(/\r?\n/)
          .map((l) => `> ${l}`)
          .join("\n");
        B.insertTextIntoChatComposer(chat.id, `引用文档 \`${file.path || fp}\`:\n${quoted}\n`);
        clearMdSelectionBar();
        B.showToast("已将选中文档片段引用到对话框");
      });

      bodyEl.querySelector("[data-wb-md-cancel-sel]")?.addEventListener("click", clearMdSelectionBar);
      bodyEl.querySelector("[data-wb-md-note-cancel]")?.addEventListener("click", () => {
        selEditor?.classList.add("hidden");
        if (noteInput) noteInput.value = "";
      });

      const addMdAnnotation = (sendNow = false) => {
        const quote = String(entry.mdSelectionText || "").trim();
        const comment = String(noteInput?.value || "").trim();
        if (!quote) return;
        if (!comment) {
          B.showToast("请输入批注内容", true);
          noteInput?.focus?.();
          return;
        }
        const item = {
          id: `mda_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          quote,
          comment,
          createdAt: Date.now(),
        };
        if (sendNow) {
          const text = formatPlanAnnotationsForChat(file.path || fp, [item]);
          B.insertTextIntoChatComposer(chat.id, text);
          clearMdSelectionBar();
          B.showToast("已将文档批注填入对话框");
        } else {
          entry.mdAnnotations.push(item);
          clearMdSelectionBar();
          renderWorkbenchShell({ forceBody: true });
        }
      };

      bodyEl.querySelector("[data-wb-md-note-add]")?.addEventListener("click", () => addMdAnnotation(false));
      bodyEl.querySelector("[data-wb-md-note-send-now]")?.addEventListener("click", () => addMdAnnotation(true));
      noteInput?.addEventListener("keydown", (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
          ev.preventDefault();
          addMdAnnotation(false);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          selEditor?.classList.add("hidden");
        }
      });

      bodyEl.querySelectorAll("[data-wb-md-del-ann]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const aid = btn.getAttribute("data-wb-md-del-ann");
          entry.mdAnnotations = entry.mdAnnotations.filter((a) => a.id !== aid);
          renderWorkbenchShell({ forceBody: true });
        });
      });

      bodyEl.querySelector("[data-wb-md-clear-anns]")?.addEventListener("click", () => {
        entry.mdAnnotations = [];
        renderWorkbenchShell({ forceBody: true });
        B.showToast("已清空文档批注");
      });

      bodyEl.querySelector("[data-wb-md-send-anns]")?.addEventListener("click", () => {
        const text = formatPlanAnnotationsForChat(file.path || fp, entry.mdAnnotations);
        if (!text) return;
        const count = entry.mdAnnotations.length;
        B.insertTextIntoChatComposer(chat.id, text);
        entry.mdAnnotations = [];
        renderWorkbenchShell({ forceBody: true });
        B.showToast(`已将 ${count} 条文档批注填入对话框`);
      });
    }

    // Delegated Click / Shift+Click code lines with in-place selection & quote bar patching (zero full re-highlight)
    const fileScrollEl = bodyEl.querySelector("[data-wb-file-scroll]");
    const syncFileSelectionInPlace = () => {
      if (!fileScrollEl) return;
      fileScrollEl.querySelectorAll(".wb-code-row.is-selected").forEach((r) => r.classList.remove("is-selected"));
      const hasSel = entry.selStart !== null && entry.selEnd !== null;
      if (hasSel) {
        for (let ln = entry.selStart; ln <= entry.selEnd; ln++) {
          const row = fileScrollEl.querySelector(`tr[data-code-ln="${ln}"]`);
          if (row) row.classList.add("is-selected");
        }
      }
      const existingBar = fileScrollEl.querySelector(".wb-quote-bar");
      if (!hasSel) {
        if (existingBar) existingBar.remove();
        return;
      }
      const labelText = `已选中 ${file.name} L${entry.selStart}${entry.selEnd !== entry.selStart ? `-L${entry.selEnd}` : ""}`;
      if (existingBar) {
        const span = existingBar.querySelector("span.truncate");
        if (span) span.textContent = labelText;
      } else {
        const wrap = document.createElement("div");
        wrap.innerHTML = `<div class="wb-quote-bar">
          <span class="truncate mono">${esc(labelText)}</span>
          <div style="display:flex;gap:5px;flex-shrink:0;">
            <button type="button" class="wb-btn primary" data-wb-file-quote>${WB_SVG.quote}<span>引用到对话</span></button>
            <button type="button" class="wb-btn" data-wb-file-clear-sel>取消</button>
          </div>
        </div>`;
        if (wrap.firstElementChild) fileScrollEl.appendChild(wrap.firstElementChild);
      }
    };
    if (entry.selStart !== null && entry.selEnd !== null) {
      syncFileSelectionInPlace();
    }

    fileScrollEl?.addEventListener("click", (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (!target) return;
      if (target.closest("[data-wb-file-clear-sel]")) {
        entry.selAnchor = entry.selStart = entry.selEnd = null;
        syncFileSelectionInPlace();
        return;
      }
      if (target.closest("[data-wb-file-quote]")) {
        const lines = String(activeCodeText || "").split(/\r?\n/);
        const s = Math.max(1, entry.selStart || 1);
        const e = Math.min(lines.length, entry.selEnd || s);
        const snippet = lines.slice(s - 1, e).join("\n");
        const range = s === e ? `L${s}` : `L${s}-L${e}`;
        const langTag = isSvg ? "xml" : file.language || ext || "";
        const block = `引用文件 \`${file.path || fp}:${range}\`:\n\`\`\`${langTag}\n${snippet}\n\`\`\`\n`;
        B.insertTextIntoChatComposer(chat.id, block);
        entry.selAnchor = entry.selStart = entry.selEnd = null;
        syncFileSelectionInPlace();
        B.showToast("已将选中代码引用到对话框");
        return;
      }
      const row = target.closest("tr[data-code-ln]");
      if (!row) return;
      const ln = Number(row.getAttribute("data-code-ln"));
      if (ev.shiftKey && entry.selAnchor !== null) {
        entry.selStart = Math.min(entry.selAnchor, ln);
        entry.selEnd = Math.max(entry.selAnchor, ln);
      } else {
        entry.selAnchor = ln;
        entry.selStart = ln;
        entry.selEnd = ln;
      }
      syncFileSelectionInPlace();
    });
  }

  async function attachFileToChatComposer(chatId, localPath, url, name, kind = "file") {
    const draftKey = `chat:${chatId}`;
    try {
      let att = null;
      if (localPath) {
        const res = await B.api("/api/attachments", {
          method: "POST",
          body: JSON.stringify({ localPath }),
        });
        att = res.attachment;
      }
      if (!att) {
        att = { kind, name: name || "附件", url: url || "", path: localPath || "" };
      }
      const cur = [...B.getDraftAttachments(draftKey), att].slice(0, 20);
      B.setDraftAttachments(draftKey, cur);
      B.refreshChatComposerAttachments(chatId, { focus: true });
      B.showToast(`已加入对话框附件: ${att.name || name}`);
    } catch (err) {
      B.showToast(`加入附件失败: ${err.message}`, true);
    }
  }

  // ==================== View 5: Session Resources ====================

  function renderResourcesBody(chat, cs, bodyEl) {
    const all = getChatResources(chat, cs);
    const filter = cs.resourcesFilter || "all";
    const sortByRecency = (list) =>
      [...list].sort(
        (a, b) =>
          (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
          (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0),
      );
    const primaryAll = sortByRecency(getPrimaryChatResources(chat, cs));
    const primaryIdSet = new Set(primaryAll.map((r) => r.id));
    const secondaryAll = sortByRecency(all.filter((r) => !primaryIdSet.has(r.id)));

    const primaryFiltered = primaryAll.filter((r) => filter === "all" || r.kind === filter);
    const secondaryFiltered = secondaryAll.filter((r) => filter === "all" || r.kind === filter);

    const cats = [
      { id: "all", label: primaryAll.length > 0 ? `全部 (${primaryAll.length})` : "全部", title: "全部高价值资源" },
      { id: "doc", label: "文档", title: "技术文档" },
      { id: "test", label: "测试", title: "测试结果" },
      { id: "browser", label: "页面", title: "浏览器与预览服务" },
      { id: "evidence", label: "佐证", title: "截图与录屏佐证" },
      { id: "artifact", label: "MR", title: "MR 与其他附件" },
    ];

    const addFormHtml = cs.addResourceOpen
      ? `<div class="wb-inline-form">
           <div class="wb-inline-form-row">
             <select class="wb-select" data-wb-add-kind>
               <option value="doc">技术文档</option>
               <option value="browser">网页 / 预览链接</option>
               <option value="evidence">截图 / 录屏佐证</option>
               <option value="artifact">重要文件 / MR</option>
             </select>
             <input type="text" class="input" data-wb-add-title placeholder="标题（可选）" />
           </div>
           <div class="wb-inline-form-row">
             <input type="text" class="input mono" data-wb-add-target placeholder="本地文件 / 目录路径 (/Users/...) 或 URL (https://...)" />
             <button type="button" class="wb-btn primary" data-wb-add-submit>添加</button>
           </div>
         </div>`
      : "";

    const renderResourceRowHtml = (r, { isSecondary = false } = {}) => {
      const isDirRes = isDirectoryResource(r);
      const isFailedTest = r.kind === "test" && (r.status === "fail" || r.status === "failed");
      const isRunningTest = r.kind === "test" && r.status === "running";
      const kindLabel = isDirRes
        ? "目录"
        : r.kind === "test"
          ? r.status === "pass" || r.status === "passed"
            ? "通过"
            : isFailedTest
              ? "失败"
              : isRunningTest
                ? "运行中"
                : r.status || "测试"
          : r.subtype === "mr"
            ? "MR"
            : r.source === "preview_server"
              ? r.status === "running" || r.status === "starting"
                ? "预览服务"
                : "已停止服务"
              : resourceKindLabel(r);
      const tc = r.testStats || r.counts || null;
      const countsStr =
        r.kind === "test" && tc && (tc.total > 0 || tc.passed > 0 || tc.failed > 0)
          ? `${tc.passed || 0} 通过${tc.failed ? ` · ${tc.failed} 失败` : ""}${tc.skipped ? ` · ${tc.skipped} 跳过` : ""}`
          : "";
      const rowTitle = formatCleanResourceTitle(r, { maxLen: 76, fallback: "未命名资源" });
      const rawSummary = String(r.summary || "").trim();
      const skipGenericSummary =
        /^(?:对话提及|来自命令输出|文档链接|产物文档|产物佐证|附件)\s*\(/.test(rawSummary) ||
        rawSummary === rowTitle;
      const conciseSub = cleanSingleLineText(
        countsStr || (!skipGenericSummary ? rawSummary : "") || (r.kind === "browser" ? r.url : isDirRes ? r.path : ""),
        96,
      );
      const metaParts = [];
      if (conciseSub && conciseSub !== rowTitle) metaParts.push(conciseSub);
      const author = String(r.memberLabel || r.author || "").trim();
      if (author && !conciseSub.includes(author)) metaParts.push(author);
      const ts = r.updatedAt || r.createdAt || 0;
      if (ts) metaParts.push(B.fmtShortAgo(ts));
      const metaTail = metaParts.join(" · ");

      return `
        <div class="wb-res-row ${r.pinned ? "is-pinned" : ""} ${isSecondary ? "is-secondary" : ""}" data-open-res-card="${esc(r.id)}" data-res-tier="${isSecondary ? "secondary" : "primary"}">
          <span class="wb-res-row-icon${isFailedTest ? " is-error" : ""}">${resourceKindIcon(r)}</span>
          <div class="wb-res-row-main">
            <div class="wb-res-row-top">
              <span class="wb-res-row-title" title="${esc(cleanSingleLineText(r.title || r.path || r.url || "", 240))}">${esc(rowTitle)}</span>
              ${r.pinned ? '<span class="wb-res-pin-dot" title="已置顶" aria-label="已置顶"></span>' : ""}
            </div>
            <div class="wb-res-row-meta">
              <span class="wb-res-meta-kind${isFailedTest ? " is-error" : isRunningTest ? " is-active" : ""}">${esc(kindLabel)}</span>
              ${metaTail ? `<span class="wb-res-meta-sep" aria-hidden="true">·</span><span class="wb-res-meta-text" title="${esc(metaTail)}">${esc(metaTail)}</span>` : ""}
            </div>
          </div>
          <div class="wb-res-row-ops">
            <button type="button" class="wb-ov-icon-btn ${r.pinned ? "active" : ""}" data-res-pin="${esc(r.id)}" data-res-pinned="${r.pinned ? "1" : "0"}" title="${r.pinned ? "取消置顶" : "置顶"}">${WB_SVG.pin}</button>
            <button type="button" class="wb-ov-icon-btn" data-res-del="${esc(r.id)}" title="移除资源">${WB_SVG.trash}</button>
          </div>
        </div>`;
    };

    const primaryListHtml = primaryFiltered.length
      ? `<div class="wb-res-list" data-wb-res-primary-list>${primaryFiltered.map((r) => renderResourceRowHtml(r)).join("")}</div>`
      : secondaryFiltered.length
        ? '<div class="wb-res-quiet-note">暂无交付级资源</div>'
        : '<div class="wb-empty">暂无资源</div>';

    const processOpen = Boolean(cs.resourcesProcessOpen);
    const processSectionHtml = secondaryFiltered.length
      ? `<div class="wb-res-process-section ${processOpen ? "is-open" : ""}" data-wb-res-process-section>
           <button type="button" class="wb-res-process-toggle" data-wb-res-toggle-process aria-expanded="${processOpen ? "true" : "false"}">
             <span class="wb-res-process-chev" aria-hidden="true">${WB_SVG.chevRight}</span>
             <span class="wb-res-process-label">过程记录 (${secondaryFiltered.length})</span>
           </button>
           ${
             processOpen
               ? `<div class="wb-res-list is-secondary" data-wb-res-secondary-list>${secondaryFiltered.map((r) => renderResourceRowHtml(r, { isSecondary: true })).join("")}</div>`
               : ""
           }
         </div>`
      : "";

    bodyEl.innerHTML = `
      <div class="wb-subbar">
        <div class="wb-subbar-left">
          <button type="button" class="wb-btn ${cs.addResourceOpen ? "active" : ""}" data-wb-toggle-add-res>${WB_SVG.plus}<span>添加资源</span></button>
        </div>
        <div class="wb-subbar-right">
          <button type="button" class="wb-btn" data-wb-res-refresh title="刷新">${WB_SVG.reload}</button>
        </div>
      </div>
      <div class="wb-filter-pills">
        ${cats
          .map(
            (c) =>
              `<button type="button" class="wb-filter-pill ${filter === c.id ? "active" : ""}" data-wb-res-cat="${esc(c.id)}" title="${esc(c.title || c.label)}">${esc(c.label)}</button>`,
          )
          .join("")}
      </div>
      <div class="wb-scroll">
        ${addFormHtml}
        ${primaryListHtml}
        ${processSectionHtml}
      </div>`;

    bodyEl.querySelector("[data-wb-res-toggle-process]")?.addEventListener("click", () => {
      cs.resourcesProcessOpen = !cs.resourcesProcessOpen;
      renderWorkbenchShell({ forceBody: true });
    });

    bodyEl.querySelector("[data-wb-toggle-add-res]")?.addEventListener("click", () => {
      cs.addResourceOpen = !cs.addResourceOpen;
      renderWorkbenchShell({ forceBody: true });
    });
    bodyEl.querySelector("[data-wb-res-refresh]")?.addEventListener("click", () => {
      void loadResourcesAndServers(chat.id, { force: true });
    });

    bodyEl.querySelectorAll("[data-wb-res-cat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cs.resourcesFilter = btn.getAttribute("data-wb-res-cat");
        renderWorkbenchShell({ forceBody: true });
      });
    });

    bodyEl.querySelector("[data-wb-add-submit]")?.addEventListener("click", async () => {
      const kind = bodyEl.querySelector("[data-wb-add-kind]")?.value || "doc";
      const title = bodyEl.querySelector("[data-wb-add-title]")?.value?.trim() || "";
      const target = bodyEl.querySelector("[data-wb-add-target]")?.value?.trim() || "";
      if (!target) {
        B.showToast("请输入文件路径或 URL", true);
        return;
      }
      if (/^(javascript|vbscript|data|blob):/i.test(target)) {
        B.showToast("不支持不安全的 URL 协议", true);
        return;
      }
      const isUrl = /^https?:\/\//i.test(target);
      try {
        const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/resources`, {
          method: "POST",
          body: JSON.stringify({
            kind,
            title: title || (isUrl ? shortUrlTitle(target) : pathBaseName(target) || target),
            path: isUrl ? "" : target,
            url: isUrl ? target : "",
          }),
        });
        if (Array.isArray(res.resources)) cs.resourcesList = res.resources;
        cs.addResourceOpen = false;
        B.showToast("已添加会话资源");
        renderWorkbenchShell({ forceBody: true });
        refreshOverviewIfCurrent(chat.id);
      } catch (err) {
        B.showToast(`添加失败: ${err.message}`, true);
      }
    });

    bodyEl.querySelectorAll("[data-open-res-card]").forEach((card) => {
      card.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-res-pin],[data-res-del]")) return;
        const rid = card.getAttribute("data-open-res-card");
        const r = all.find((x) => x.id === rid);
        if (r) openResourceItem(chat.id, r);
      });
    });

    bodyEl.querySelectorAll("[data-res-pin]").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const rid = btn.getAttribute("data-res-pin");
        const pinned = btn.getAttribute("data-res-pinned") !== "1";
        try {
          const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/resources/${encodeURIComponent(rid)}`, {
            method: "PATCH",
            body: JSON.stringify({ pinned }),
          });
          if (Array.isArray(res.resources)) cs.resourcesList = res.resources;
          else await loadResourcesAndServers(chat.id, { force: true });
          renderWorkbenchShell({ forceBody: true });
          refreshOverviewIfCurrent(chat.id);
        } catch (err) {
          B.showToast(err.message, true);
        }
      });
    });

    bodyEl.querySelectorAll("[data-res-del]").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const rid = btn.getAttribute("data-res-del");
        try {
          const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/resources/${encodeURIComponent(rid)}`, { method: "DELETE" });
          if (Array.isArray(res.resources)) cs.resourcesList = res.resources;
          else cs.resourcesList = all.filter((x) => x.id !== rid);
          B.showToast("已移除该资源");
          renderWorkbenchShell({ forceBody: true });
          refreshOverviewIfCurrent(chat.id);
        } catch (err) {
          B.showToast(err.message, true);
        }
      });
    });
  }

  // ==================== View 6: Resource Detail (Test / Doc / Evidence / Artifact) ====================

  function resolveEvidenceMediaUrl(chatId, item) {
    if (!item || typeof item !== "object") return "";
    const isDirectMediaUrl = (u) =>
      Boolean(
        u &&
          (u.startsWith("/api/") ||
            /\.(?:png|jpe?g|webp|gif|bmp|svg|ico|avif|mp4|webm|mov|m4v|ogv)(?:[?#].*)?$/i.test(u)),
      );
    const rawUrl = String(item.rawUrl || "").trim();
    const directUrl = String(item.url || "").trim();
    const fallbackRawUrl = item.path
      ? `/api/chats/${encodeURIComponent(chatId)}/files/raw?path=${encodeURIComponent(item.path)}`
      : "";
    return (
      (isDirectMediaUrl(rawUrl) && rawUrl) ||
      (isDirectMediaUrl(directUrl) && directUrl) ||
      fallbackRawUrl ||
      rawUrl ||
      directUrl ||
      ""
    );
  }

  function bindEvidenceMediaDirFallback(mediaEl, chatId, cs, targetPath) {
    if (!mediaEl || !targetPath) return;
    mediaEl.addEventListener("error", () => {
      const cached = cs.fileCache.get(targetPath);
      if (cached?.loading || cached?.data?.kind === "directory") return;
      if (cached && (!cached.error || cached._dirProbed)) return;
      void loadFileContent(chatId, targetPath, { force: Boolean(cached?.error), dirProbe: true });
    });
  }

  function renderResourceDetailBody(chat, cs, tab, bodyEl) {
    const all = getChatResources(chat, cs);
    const res = all.find((r) => r.id === tab.resourceId);
    if (!res) {
      bodyEl.innerHTML = '<div class="wb-empty">该资源不存在或已被移除</div>';
      return;
    }

    if (res.kind === "test") {
      renderTestDetailBody(chat, cs, res, all, bodyEl);
      return;
    }

    if (isDirectoryResource(res) && res.path) {
      renderFilePreviewBody(chat, cs, { ...tab, path: res.path, title: res.title || pathBaseName(res.path) }, bodyEl);
      return;
    }

    if (res.kind === "evidence") {
      if (res.path && cs.fileCache.get(res.path)?.data?.kind === "directory") {
        renderFilePreviewBody(chat, cs, { ...tab, path: res.path, title: res.title || pathBaseName(res.path) }, bodyEl);
        return;
      }
      const mediaUrl = resolveEvidenceMediaUrl(chat.id, res);
      const isVid =
        /\.(mp4|webm|mov|m4v|ogv)(?:[?#].*)?$/i.test(res.path || mediaUrl || "") ||
        String(res.mimeType || "").startsWith("video/");
      const evSourceUrl = res.sourceUrl || res.meta?.sourceUrl || res.meta?.pageUrl || "";
      bodyEl.innerHTML = `
        <div class="wb-subbar">
          <div class="wb-subbar-left">
            <strong class="truncate">${esc(res.title || "截图 / 录屏佐证")}</strong>
          </div>
          <div class="wb-subbar-right">
            <button type="button" class="wb-btn primary" data-ev-attach>加入对话框附件</button>
            ${res.path && isLocalHost() ? '<button type="button" class="wb-btn" data-ev-finder>访达</button>' : ""}
          </div>
        </div>
        <div class="wb-media-stage">
          ${
            isVid
              ? `<video controls src="${esc(mediaUrl)}" data-preview-video></video>`
              : `<img src="${esc(mediaUrl)}" alt="${esc(res.title || "佐证")}" data-preview-img="${esc(mediaUrl)}" data-preview-name="${esc(res.title || "佐证")}" />`
          }
          <div class="muted" style="font-size:11.5px;text-align:center;">
            ${res.summary ? `<div>${esc(res.summary)}</div>` : ""}
            ${evSourceUrl ? `<div class="mono">${esc(evSourceUrl)}</div>` : ""}
          </div>
        </div>`;

      bodyEl.querySelector("[data-preview-img]")?.addEventListener("click", (ev) => {
        B.openImageLightbox(ev.currentTarget.getAttribute("data-preview-img"), ev.currentTarget.getAttribute("data-preview-name"), { triggerEl: ev.currentTarget });
      });
      bindEvidenceMediaDirFallback(bodyEl.querySelector("[data-preview-img],[data-preview-video]"), chat.id, cs, res.path);
      bodyEl.querySelector("[data-ev-attach]")?.addEventListener("click", () => {
        void attachFileToChatComposer(chat.id, res.path || "", mediaUrl, res.title || "evidence.png", isVid ? "file" : "image");
      });
      bodyEl.querySelector("[data-ev-finder]")?.addEventListener("click", async () => {
        try {
          await B.api(`/api/chats/${encodeURIComponent(chat.id)}/files/open`, {
            method: "POST",
            body: JSON.stringify({ path: res.path, reveal: true }),
          });
        } catch (err) {
          B.showToast(err.message, true);
        }
      });
      return;
    }

    // Doc / Artifact / Generic
    if (res.path && !/^https?:\/\//i.test(res.url || "")) {
      renderFilePreviewBody(chat, cs, { ...tab, path: res.path }, bodyEl);
      return;
    }

    const safeHttpUrl = /^https?:\/\//i.test(res.url || "") ? res.url : "";
    bodyEl.innerHTML = `
      <div class="wb-subbar">
        <div class="wb-subbar-left"><strong class="truncate">${esc(res.title || "资源详情")}</strong></div>
        <div class="wb-subbar-right">
          ${safeHttpUrl ? '<button type="button" class="wb-btn primary" data-res-open-browser>在浏览器打开</button>' : ""}
          ${safeHttpUrl ? `<a class="wb-btn" href="${esc(safeHttpUrl)}" target="_blank" rel="noopener" style="text-decoration:none;">外部打开</a>` : ""}
        </div>
      </div>
      <div class="wb-scroll">
        <div class="wb-test-banner">
          <div style="display:flex;gap:8px;align-items:center;">
            <span class="tag">${esc(resourceKindLabel(res))}</span>
            <span class="muted">${B.fmtDateTime(res.updatedAt || res.createdAt)}</span>
          </div>
          ${res.url ? `<div class="wb-test-cmd">${esc(res.url)}</div>` : ""}
          ${res.summary ? `<div class="prose">${B.renderSafeMarkdown(res.summary, { chatId: chat.id })}</div>` : ""}
        </div>
      </div>`;

    bodyEl.querySelector("[data-res-open-browser]")?.addEventListener("click", () => {
      if (safeHttpUrl) openWorkbenchTab(chat.id, { kind: "browser", url: safeHttpUrl, title: res.title || shortUrlTitle(safeHttpUrl) });
    });
    const resProse = bodyEl.querySelector(".prose");
    if (resProse) {
      B.bindImagePreviewClicks?.(resProse);
      B.bindWorkbenchChatLinks?.(resProse, chat.id);
      try {
        window.WorkbenchMermaidLite?.hydrateContainer?.(resProse);
      } catch {}
    }
  }

  function renderTestDetailBody(chat, cs, res, allResources, bodyEl) {
    const isPass = res.status === "pass" || res.status === "passed";
    const isFail = res.status === "fail" || res.status === "failed";
    const isRunning = res.status === "running";
    const counts = res.testStats || res.counts || {};

    // Prefer full persisted logFile if available, else fall back to inline logPreview / logText / output
    const logPath = res.logFile || res.logPath || "";
    let logText = "";
    if (logPath) {
      const cached = cs.fileCache.get(logPath);
      if (!cached) {
        void loadFileContent(chat.id, logPath);
      } else if (cached.data?.content) {
        logText = cached.data.content;
      }
    }
    if (!logText) {
      logText = res.logPreview || res.logText || res.output || "";
    }
    const cleanLog = stripAnsi(logText);
    const logLines = cleanLog ? cleanLog.split(/\r?\n/) : [];

    // Linked visual evidence (screenshots / screen recordings)
    const linkedEvidence = allResources.filter(
      (r) =>
        r.kind === "evidence" &&
        (r.linkedTestId === res.id || (Array.isArray(res.evidenceIds) && res.evidenceIds.includes(r.id))),
    );

    const evidenceStripHtml = linkedEvidence.length
      ? `
        <div style="margin-bottom:12px;">
          <div class="wb-ov-sec-head" style="padding:0 0 4px;"><span>关联截图 / 录屏佐证 (${linkedEvidence.length})</span></div>
          <div class="wb-evidence-strip">
            ${linkedEvidence
              .map((ev) => {
                const u = resolveEvidenceMediaUrl(chat.id, ev);
                const isVid =
                  /\.(mp4|webm|mov|m4v|ogv)(?:[?#].*)?$/i.test(ev.path || u || "") ||
                  String(ev.mimeType || "").startsWith("video/");
                return `
                <div class="wb-evidence-thumb" data-ev-open="${esc(ev.id)}" data-ev-img="${isVid ? "" : esc(u)}" data-ev-name="${esc(ev.title || "佐证")}">
                  ${isVid ? `<video controls src="${esc(u)}"></video>` : `<img src="${esc(u)}" alt="${esc(ev.title || "")}" loading="lazy" />`}
                  <span>${esc(ev.title || "佐证")}</span>
                </div>`;
              })
              .join("")}
          </div>
        </div>`
      : "";

    const logHtml = logLines.length
      ? `<div class="wb-test-log">${logLines
          .map((line) => {
            const failLine = /(FAIL|ERROR|AssertionError|TypeError|ReferenceError|SyntaxError|✖|✘|\bnot ok\b|panic:|Expected:|Received:)/i.test(line);
            const passLine = !failLine && /(PASS|✔|✓|\bok \d)/i.test(line);
            return `<div class="wb-test-log-line ${failLine ? "is-fail" : passLine ? "is-pass" : ""}">${esc(line)}</div>`;
          })
          .join("")}</div>`
      : logPath && cs.fileCache.get(logPath)?.loading
        ? '<div class="wb-empty"><span class="shimmer-text">加载完整测试日志中...</span></div>'
        : '<div class="wb-empty">暂无日志输出</div>';

    bodyEl.innerHTML = `
      <div class="wb-subbar">
        <div class="wb-subbar-left">
          <span class="tag ${isFail ? "tag-red" : ""}">${isRunning ? "运行中" : isPass ? "测试通过" : isFail ? "测试失败" : esc(res.status || "测试结果")}</span>
          <strong class="truncate" style="font-size:12.4px;">${esc(res.title || "测试结果")}</strong>
        </div>
        <div class="wb-subbar-right">
          <button type="button" class="wb-btn" data-test-quote>${WB_SVG.quote}<span>引用失败信息到对话</span></button>
          <button type="button" class="wb-btn primary" data-test-rerun ${isRunning ? "disabled" : ""}>${WB_SVG.play}<span>${isRunning ? "运行中..." : "在本地重新运行"}</span></button>
        </div>
      </div>
      <div class="wb-scroll">
        <div class="wb-test-banner">
          <div class="wb-test-counts">
            ${counts.passed !== undefined ? `<span class="tag">通过 ${counts.passed}</span>` : ""}
            ${counts.failed !== undefined ? `<span class="tag ${counts.failed > 0 ? "tag-red" : ""}">失败 ${counts.failed}</span>` : ""}
            ${counts.skipped ? `<span class="tag">跳过 ${counts.skipped}</span>` : ""}
            ${res.exitCode !== undefined && res.exitCode !== null ? `<span class="tag ${res.exitCode !== 0 ? "tag-red" : ""}">退出码 ${res.exitCode}</span>` : ""}
            ${res.durationMs ? `<span class="muted mono">${esc(B.fmtDuration(res.durationMs))}</span>` : ""}
          </div>
          ${res.command ? `<div class="wb-test-cmd" title="${esc(res.command)}">$ ${esc(res.command)}</div>` : ""}
          ${res.summary ? `<div class="muted" style="font-size:12px;">${esc(res.summary)}</div>` : ""}
        </div>
        ${evidenceStripHtml}
        ${logHtml}
      </div>`;

    bodyEl.querySelectorAll("[data-ev-open]").forEach((card) => {
      card.addEventListener("click", (ev) => {
        if (ev.target.tagName === "VIDEO") return;
        const imgUrl = card.getAttribute("data-ev-img");
        if (imgUrl) {
          B.openImageLightbox(imgUrl, card.getAttribute("data-ev-name") || "佐证", { triggerEl: card });
        } else {
          const id = card.getAttribute("data-ev-open");
          const item = allResources.find((x) => x.id === id);
          if (item) openResourceItem(chat.id, item);
        }
      });
    });

    bodyEl.querySelector("[data-test-quote]")?.addEventListener("click", () => {
      const failLines = logLines.filter((l) => /(FAIL|ERROR|AssertionError|TypeError|✖|✘|\bnot ok\b|Expected|Received|at\s+)/i.test(l));
      const excerpt = (failLines.length ? failLines.slice(0, 28) : logLines.slice(-28)).join("\n");
      const text = [
        `测试结果引用：**${res.title || "测试"}** (${res.status || "unknown"}${res.exitCode !== undefined ? `, exit=${res.exitCode}` : ""})`,
        res.command ? `命令：\`${res.command}\`` : "",
        excerpt ? `\`\`\`text\n${excerpt}\n\`\`\`` : "",
      ]
        .filter(Boolean)
        .join("\n") + "\n";
      B.insertTextIntoChatComposer(chat.id, text);
      B.showToast("已将测试失败信息引用到对话框");
    });

    bodyEl.querySelector("[data-test-rerun]")?.addEventListener("click", async () => {
      try {
        B.showToast("已在本地重新运行测试...");
        const r = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/resources/${encodeURIComponent(res.id)}/rerun`, {
          method: "POST",
          body: "{}",
        });
        if (Array.isArray(r.resources)) cs.resourcesList = r.resources;
        if (r.resource?.logFile) cs.fileCache.delete(r.resource.logFile);
        if (r.resource?.logPath) cs.fileCache.delete(r.resource.logPath);
        B.showToast(r.resource?.status === "passed" || r.resource?.status === "pass" ? "重跑通过" : "重跑完成，已更新报告");
        renderWorkbenchShell({ forceBody: true });
        refreshOverviewIfCurrent(chat.id);
      } catch (err) {
        B.showToast(`重跑失败: ${err.message}`, true);
      }
    });
  }

  // ==================== View 7: Browser (Native WKWebView + Web Proxy + DevTools Drawer) ====================

  function getDevtoolsCounts(b) {
    const consoleLogs = Array.isArray(b.consoleLogs) ? b.consoleLogs : [];
    const networkLogs = Array.isArray(b.networkLogs) ? b.networkLogs : [];
    let errorCount = 0;
    let warnCount = 0;
    for (const c of consoleLogs) {
      if (c.level === "error") errorCount++;
      else if (c.level === "warn") warnCount++;
    }
    let failedNetCount = 0;
    for (const n of networkLogs) {
      if (isNetworkEntryFailed(n)) failedNetCount++;
    }
    return {
      consoleTotal: consoleLogs.length,
      errorCount,
      warnCount,
      networkTotal: networkLogs.length,
      failedNetCount,
      problemCount: errorCount + failedNetCount,
    };
  }

  function formatUrlPathShort(rawUrl) {
    try {
      const u = new URL(rawUrl);
      return `${u.pathname}${u.search}` || "/";
    } catch {
      return String(rawUrl || "");
    }
  }

  function renderDevtoolsListHtml(b) {
    if (b.devtoolsTab === "network") {
      const filter = b.networkFilter || "all";
      const q = String(b.networkSearch || "").trim().toLowerCase();
      const filtered = (b.networkLogs || []).filter((n) => {
        const isFail = isNetworkEntryFailed(n);
        if (filter === "failed" && !isFail) return false;
        if (filter === "api" && n.kind !== "fetch" && n.kind !== "xhr") return false;
        if (filter === "resource" && n.kind !== "resource") return false;
        if (q) {
          const hay = `${n.method || ""} ${n.url || ""} ${n.status || ""} ${n.error || ""} ${n.initiatorType || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (!filtered.length) {
        return `<div class="wb-dt-empty">${(b.networkLogs || []).length ? "当前筛选条件下无网络请求" : "暂无网络请求记录"}</div>`;
      }
      return filtered
        .map((n) => {
          const lid = n._lid || n.id || "";
          const expanded = b.expandedLogIds.has(lid);
          const { isFail, statusCls, statusLabel } = getNetworkStatusPresentation(n);
          const durStr = n.durationMs ? `${Math.round(n.durationMs)}ms` : "";
          const detailParts = [];
          if (expanded) {
            if (n.url) detailParts.push(`URL: ${n.url}`);
            if (n.statusText) detailParts.push(`Status: ${statusLabel} ${n.statusText}`);
            if (n.error) detailParts.push(`Error: ${n.error}`);
            if (n.requestBodyPreview) detailParts.push(`Request:\n${n.requestBodyPreview}`);
            if (n.responseBodyPreview) detailParts.push(`Response:\n${n.responseBodyPreview}`);
          }
          const isBgNet = n.telemetrySource === "background" || n.source === "background";
          return `
          <div class="wb-dt-row ${isFail ? "is-failed" : ""}" data-dt-row="${esc(lid)}">
            <div class="wb-dt-row-main">
              <span class="wb-dt-status ${statusCls}">${esc(statusLabel)}</span>
              <span class="wb-dt-method">${esc(String(n.method || "GET").toUpperCase())}</span>
              <span class="wb-dt-url" title="${esc(n.url || "")}">${esc(formatUrlPathShort(n.url || ""))}</span>
              ${isBgNet ? '<span class="wb-dt-src-tag" title="来自后台自动化浏览器">后台</span>' : ""}
              <span class="wb-dt-meta">${esc(n.kind || n.initiatorType || "")}${durStr ? ` · ${durStr}` : ""}</span>
            </div>
            ${expanded && detailParts.length ? `<div class="wb-dt-detail">${esc(detailParts.join("\n\n"))}</div>` : ""}
          </div>`;
        })
        .join("");
    }

    // Console tab
    const filter = b.consoleFilter || "all";
    const q = String(b.consoleSearch || "").trim().toLowerCase();
    const filtered = (b.consoleLogs || []).filter((c) => {
      const lv = String(c.level || "log").toLowerCase();
      if (filter === "error" && lv !== "error") return false;
      if (filter === "warn" && lv !== "warn") return false;
      if (filter === "log" && !["log", "info", "debug"].includes(lv)) return false;
      if (q) {
        const hay = `${c.text || ""} ${c.stack || ""} ${c.source || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (!filtered.length) {
      return `<div class="wb-dt-empty">${(b.consoleLogs || []).length ? "当前筛选条件下无控制台日志" : "暂无控制台日志"}</div>`;
    }
    return filtered
      .map((c) => {
        const lid = c._lid || c.id || "";
        const expanded = b.expandedLogIds.has(lid);
        const lv = String(c.level || "log").toLowerCase();
        const dotCls = lv === "error" ? "red" : "";
        const hasExtra = Boolean(c.stack || c.source || (c.argsPreview && c.argsPreview !== c.text));
        const extraText = [
          c.source ? `Source: ${c.source}` : "",
          c.argsPreview && c.argsPreview !== c.text ? c.argsPreview : "",
          c.stack || "",
        ]
          .filter(Boolean)
          .join("\n");
        const isBgCon = c.telemetrySource === "background";
        return `
        <div class="wb-dt-row lvl-${esc(lv)}" data-dt-row="${esc(lid)}">
          <div class="wb-dt-row-main">
            <span class="status-dot ${dotCls}" style="margin-top:5px;"></span>
            <span class="wb-dt-ts">${esc(B.fmtTime(c.ts))}</span>
            ${isBgCon ? '<span class="wb-dt-src-tag" title="来自后台自动化浏览器">后台</span>' : ""}
            <span class="wb-dt-text">${esc(c.text || c.argsPreview || "")}</span>
            ${hasExtra ? `<span class="wb-dt-meta">${expanded ? "▾" : "▸"}</span>` : ""}
          </div>
          ${expanded && extraText ? `<div class="wb-dt-detail">${esc(extraText)}</div>` : ""}
        </div>`;
      })
      .join("");
  }

  function renderDevtoolsToolbarHtml(b) {
    if (b.devtoolsTab === "network") {
      const f = b.networkFilter || "all";
      return `
        <div class="wb-devtools-filters">
          <button type="button" class="wb-dt-pill ${f === "all" ? "active" : ""}" data-dt-net-filter="all">全部</button>
          <button type="button" class="wb-dt-pill ${f === "failed" ? "active" : ""}" data-dt-net-filter="failed">失败</button>
          <button type="button" class="wb-dt-pill ${f === "api" ? "active" : ""}" data-dt-net-filter="api">API</button>
          <button type="button" class="wb-dt-pill ${f === "resource" ? "active" : ""}" data-dt-net-filter="resource">资源</button>
        </div>
        <div class="wb-devtools-tools-right">
          <input type="search" class="wb-dt-search" data-dt-search value="${esc(b.networkSearch || "")}" placeholder="过滤 URL / 状态..." />
          <button type="button" class="wb-btn wb-dt-action-btn" data-dt-quote-net title="将失败的网络请求引用到对话框">${WB_SVG.quote}<span>引用异常</span></button>
          <button type="button" class="wb-btn wb-dt-action-btn" data-dt-clear="network">清空</button>
        </div>`;
    }
    const f = b.consoleFilter || "all";
    return `
      <div class="wb-devtools-filters">
        <button type="button" class="wb-dt-pill ${f === "all" ? "active" : ""}" data-dt-con-filter="all">全部</button>
        <button type="button" class="wb-dt-pill ${f === "error" ? "active" : ""}" data-dt-con-filter="error">报错</button>
        <button type="button" class="wb-dt-pill ${f === "warn" ? "active" : ""}" data-dt-con-filter="warn">警告</button>
        <button type="button" class="wb-dt-pill ${f === "log" ? "active" : ""}" data-dt-con-filter="log">日志</button>
      </div>
      <div class="wb-devtools-tools-right">
        <input type="search" class="wb-dt-search" data-dt-search value="${esc(b.consoleSearch || "")}" placeholder="搜索日志..." />
        <button type="button" class="wb-btn wb-dt-action-btn" data-dt-quote-con title="将最近控制台报错引用到对话框">${WB_SVG.quote}<span>引用报错</span></button>
        <button type="button" class="wb-btn wb-dt-action-btn" data-dt-clear="console">清空</button>
      </div>`;
  }

  let _devtoolsRafId = 0;
  let _devtoolsPendingChatId = "";

  function scheduleDevtoolsUpdate(chatId) {
    _devtoolsPendingChatId = chatId;
    if (_devtoolsRafId) return;
    if (typeof requestAnimationFrame === "function") {
      _devtoolsRafId = requestAnimationFrame(() => {
        _devtoolsRafId = 0;
        const cid = _devtoolsPendingChatId;
        _devtoolsPendingChatId = "";
        if (cid) updateDevtoolsInPlace(cid);
      });
    } else {
      updateDevtoolsInPlace(chatId);
    }
  }

  function updateDevtoolsInPlace(chatId, tabId = "") {
    if (!isVisibleWorkbenchForChat(chatId)) return;
    const cs = wb.chatStates.get(chatId);
    if (!cs) return;
    const slot = getChatSlot(chatId);
    if (!slot) return;
    const counts = getDevtoolsCounts(cs.browserShared);
    const displayNum = counts.problemCount > 0 ? counts.problemCount : counts.consoleTotal + counts.networkTotal;

    // 1. Update toolbar DevTools badge (inside more menu) and restrained 6px indicator dot on '···' button across mounted panes
    const updatePaneIndicators = (rootEl) => {
      if (!rootEl || typeof rootEl.querySelector !== "function") return;
      const badgeEl = rootEl.querySelector("[data-wb-devtools-badge]");
      if (badgeEl) {
        badgeEl.textContent = String(displayNum > 99 ? "99+" : displayNum);
        badgeEl.classList.toggle("is-err", counts.problemCount > 0);
        badgeEl.classList.toggle("hidden", displayNum === 0);
      }
      const moreDot = rootEl.querySelector("[data-wb-browser-more-dot]");
      if (moreDot) {
        moreDot.classList.toggle("hidden", counts.problemCount === 0);
      }
      const moreBtn = rootEl.querySelector("[data-wb-browser-more-btn]");
      if (moreBtn) {
        moreBtn.title = counts.problemCount > 0 ? `更多操作（${counts.problemCount} 项控制台/网络异常）` : "更多操作";
      }
    };
    if (tabId) {
      updatePaneIndicators(getBrowserTabPaneEl(chatId, tabId) || getChatSlotEl(chatId));
    } else if (slot.browserPanes && slot.browserPanes.size > 0) {
      for (const paneEntry of slot.browserPanes.values()) {
        updatePaneIndicators(paneEntry.paneEl);
      }
    } else {
      updatePaneIndicators(getChatSlotEl(chatId));
    }

    const targetTabId = String(tabId || "").trim() || getActiveBrowserTab(cs)?.id || "";
    const bt = targetTabId && cs.browserTabs?.has(targetTabId) ? cs.browserTabs.get(targetTabId) : getActiveOrPendingBrowserTabState(cs);
    if (!bt) return;
    const b = bt.view;

    const drawer = queryBrowserPane(chatId, targetTabId, "[data-wb-devtools-drawer]");
    if (!drawer || drawer.classList.contains("hidden")) return;

    // 2. Update sub-tab labels
    const conTab = drawer.querySelector("[data-dt-tab='console']");
    if (conTab) {
      const nextConHtml = `<span>控制台 (${counts.consoleTotal})</span>${counts.errorCount > 0 ? `<span class="wb-dt-badge is-err">${counts.errorCount}</span>` : ""}`;
      if (conTab.innerHTML !== nextConHtml) conTab.innerHTML = nextConHtml;
    }
    const netTab = drawer.querySelector("[data-dt-tab='network']");
    if (netTab) {
      const nextNetHtml = `<span>网络 (${counts.networkTotal})</span>${counts.failedNetCount > 0 ? `<span class="wb-dt-badge is-err">${counts.failedNetCount}</span>` : ""}`;
      if (netTab.innerHTML !== nextNetHtml) netTab.innerHTML = nextNetHtml;
    }

    // 3. Update list in place preserving scroll-to-bottom behavior without disturbing search input
    const listEl = drawer.querySelector("[data-wb-devtools-list]");
    if (listEl) {
      const wasAtBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 36;
      const prevTop = listEl.scrollTop;
      listEl.innerHTML = renderDevtoolsListHtml(b);
      if (!listEl.dataset.dtClickBound) {
        listEl.dataset.dtClickBound = "1";
        const boundTabId = bt.tabId;
        listEl.addEventListener("click", (ev) => {
          const row = ev.target instanceof Element ? ev.target.closest("[data-dt-row]") : null;
          if (!row) return;
          const lid = row.getAttribute("data-dt-row");
          if (!lid) return;
          const targetCs = wb.chatStates.get(chatId);
          if (!targetCs) return;
          const targetBt = (boundTabId && targetCs.browserTabs?.get(boundTabId)) || getActiveOrPendingBrowserTabState(targetCs);
          if (!targetBt) return;
          if (targetBt.expandedLogIds.has(lid)) targetBt.expandedLogIds.delete(lid);
          else targetBt.expandedLogIds.add(lid);
          updateDevtoolsInPlace(chatId, boundTabId);
        });
      }
      listEl.scrollTop = wasAtBottom ? listEl.scrollHeight : prevTop;
    }
  }

  function isBgSyncPaused(b) {
    if (!b) return false;
    if (b.autoSyncBg === false) return b.bgManualPause !== false;
    if (b.bgTabFollowPaused === true && b.activeBgTabId) return true;
    return false;
  }

  function formatBgPillLabel(b) {
    if (!b) return "";
    if (isBgSyncPaused(b)) return "已暂停同步";
    if (b.autoSyncBg === false) {
      if (b.bgBusy) return "后台运行中";
      if (b.bgUrl) return "后台页面";
      return "";
    }
    if (b.bgBusy) return "实时同步中";
    if (isViewingBackground(b)) return "实时同步";
    if (b.bgUrl) return "后台页面";
    return "";
  }

  function formatBgPillTitle(b) {
    if (!b) return "";
    const bgDesc = b.bgUrl ? `${b.bgTitle || shortUrlTitle(b.bgUrl)} (${b.bgUrl})` : "";
    if (isBgSyncPaused(b)) {
      if (b.bgBusy) {
        return `已暂停自动同步 · Agent 后台运行中 (${b.bgActionLabel || "执行中..."})${bgDesc ? ` · ${bgDesc}` : ""} · 点击立即恢复自动实时同步`;
      }
      return `已暂停自动同步${bgDesc ? ` · 后台页面: ${bgDesc}` : ""} · 点击立即恢复自动实时同步`;
    }
    if (b.autoSyncBg === false) {
      if (b.bgBusy) {
        return `Agent 后台运行中 (${b.bgActionLabel || "执行中..."})${bgDesc ? ` · ${bgDesc}` : ""} · 本标签独立浏览未跟随 · 点击可切换查看实时后台画面`;
      }
      if (b.bgUrl) {
        return `后台自动化页面: ${bgDesc} · 本标签独立浏览 · 点击可切换查看后台画面`;
      }
      return "";
    }
    if (b.bgBusy) {
      return `已默认实时同步后台任务 (${b.bgActionLabel || "执行中..."})${bgDesc ? ` · ${bgDesc}` : ""} · 点击可暂停自动同步`;
    }
    if (isViewingBackground(b)) {
      return `已开启后台页面实时同步${bgDesc ? `: ${bgDesc}` : ""} · 点击可暂停自动同步并切回独立浏览`;
    }
    if (b.bgUrl) {
      return `后台自动化页面: ${bgDesc} · 点击立即切回后台画面（下次新后台任务将自动实时同步）`;
    }
    return "";
  }

  function formatBgMenuLabel(b) {
    if (!b) return "后台画面同步";
    if (isBgSyncPaused(b)) return "恢复后台同步";
    if (b.autoSyncBg !== false && (b.bgBusy || isViewingBackground(b))) return "暂停后台同步";
    return "切回后台画面";
  }

  function applyBgPillStateToEl(pill, b) {
    if (!pill || !b) return;
    const paused = isBgSyncPaused(b);
    const hasBgContext = Boolean(b.bgBusy || b.bgUrl || paused);
    const inlineVisible = Boolean(b.bgBusy);
    const live = !paused && b.autoSyncBg !== false && Boolean(b.bgBusy || isViewingBackground(b));
    const busy = !paused && b.autoSyncBg !== false && Boolean(b.bgBusy);
    const label = formatBgPillLabel(b);
    pill.classList.toggle("hidden", !inlineVisible);
    pill.classList.toggle("is-busy", busy);
    pill.classList.toggle("is-live", live);
    pill.classList.toggle("is-paused", paused);
    pill.disabled = !hasBgContext;
    pill.title = formatBgPillTitle(b);
    pill.setAttribute("aria-label", label || "后台实时同步");
    pill.setAttribute("aria-pressed", String(live));
    const dot = pill.querySelector("[data-wb-bg-dot]");
    if (dot) dot.classList.toggle("is-active", live);
    const lbl = pill.querySelector("[data-wb-bg-pill-text]");
    if (lbl) lbl.textContent = label;
  }

  function applyBgMenuStateToEl(item, b) {
    if (!item || !b) return;
    const paused = isBgSyncPaused(b);
    const hasBgContext = Boolean(b.bgBusy || b.bgUrl || paused);
    const live = !paused && b.autoSyncBg !== false && Boolean(b.bgBusy || isViewingBackground(b));
    const label = formatBgMenuLabel(b);
    const stateText = formatBgPillLabel(b);
    item.classList.toggle("hidden", !hasBgContext);
    item.disabled = !hasBgContext;
    item.title = formatBgPillTitle(b);
    const dot = item.querySelector("[data-wb-bg-menu-dot]");
    if (dot) dot.classList.toggle("is-active", live);
    const lbl = item.querySelector("[data-wb-bg-menu-label]");
    if (lbl) lbl.textContent = label;
    const st = item.querySelector("[data-wb-bg-menu-state]");
    if (st) st.textContent = stateText;
  }

  function updateBackgroundStatusIndicatorInPlace(chatId, tabId = "") {
    if (!isVisibleWorkbenchForChat(chatId)) return;
    const cs = wb.chatStates.get(chatId);
    if (!cs) return;
    const applyToPane = (rootEl, view) => {
      if (!rootEl || typeof rootEl.querySelector !== "function") return;
      const pill = rootEl.querySelector("[data-wb-bg-pill]");
      if (pill) applyBgPillStateToEl(pill, view);
      const menuSync = rootEl.querySelector("[data-wb-bg-menu-sync]");
      if (menuSync) applyBgMenuStateToEl(menuSync, view);
    };
    const tid = String(tabId || "").trim();
    if (tid) {
      applyToPane(getBrowserTabPaneEl(chatId, tid) || getChatSlotEl(chatId), getBrowserTabView(cs, tid));
      return;
    }
    const slot = getChatSlot(chatId);
    if (slot?.browserPanes && slot.browserPanes.size > 0) {
      for (const [bid, paneEntry] of slot.browserPanes.entries()) {
        applyToPane(paneEntry.paneEl, getBrowserTabView(cs, bid));
      }
      return;
    }
    applyToPane(getChatSlotEl(chatId), cs.browser);
  }

  function syncLiveBackgroundViewIfVisible(chatId, tabId = "") {
    const cid = String(chatId || "").trim();
    if (!cid) return false;
    const cs = wb.chatStates.get(cid);
    if (!cs) return false;
    const tid = String(tabId || "").trim();
    const bt = tid && cs.browserTabs?.has(tid) ? cs.browserTabs.get(tid) : getActiveOrPendingBrowserTabState(cs);
    if (!bt) return false;
    const b = bt.view;

    // Non-intrusive updates that never open workbench, switch tabs, close drawers, or invoke syncBounds
    updateBrowserToolbarInPlace(cs, cid, { tabId: bt.tabId, syncBounds: false });
    updateBackgroundStatusIndicatorInPlace(cid, bt.tabId);

    if (!isVisibleWorkbenchForChat(cid)) return false;
    const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
    if (activeTab?.kind !== "browser") return false;
    if (bt.tabId && activeTab.id !== bt.tabId) return false;
    if (bt.serversDrawerOpen) return false;
    if (!isViewingBackground(b)) return false;

    const slot = getChatSlot(cid);
    const paneEntry = slot?.browserPanes?.get(activeTab.id) || null;
    const viewport = queryBrowserPane(cid, activeTab.id, "[data-wb-browser-viewport]");
    const isEmptyStage =
      !viewport ||
      viewport.getAttribute?.("data-wb-viewport-mode") === "empty" ||
      Boolean(viewport.querySelector?.("[data-wb-browser-empty]")) ||
      paneEntry?.viewportMode === "empty" ||
      (!paneEntry && slot?.lastBrowserViewportMode === "empty");

    if (isEmptyStage) {
      renderWorkbenchShell({ forceBody: true });
      return true;
    }

    if (isNativeBrowser()) {
      syncNativeBrowserBounds({ force: true });
    } else if (isRemoteNativeStreamActive(bt)) {
      const stageHost = viewport.querySelector?.("[data-wb-remote-stage-host]");
      if (!stageHost) {
        renderWorkbenchShell({ forceBody: true });
      } else if (paneEntry) {
        const chat = getChatById(cid);
        mountOrUpdateRemoteStageForPane(chat, cs, activeTab, paneEntry, paneEntry.paneEl);
        syncWebBgIframeBounds(cid);
      }
    } else {
      syncWebBgIframeBounds(cid);
    }
    return true;
  }

  function syncBackgroundToForeground(chatId, tabId = "") {
    const cid = chatId || wb.activeChatId;
    if (!cid) return false;
    const cs = wb.chatStates.get(cid);
    const shared = cs?.browserShared;
    const activeBgId = String(shared?.activeBgTabId || "").trim();
    const activeBgRec = activeBgId && shared?.bgTabs?.has(activeBgId) ? shared.bgTabs.get(activeBgId) : null;
    const bgUrl = normalizeNavUrl(activeBgRec?.url || shared?.bgUrl || "");
    if (!cs || !bgUrl) return false;
    shared.bgTabFollowPaused = false;
    shared.bgUrl = bgUrl;
    if (activeBgId) clearBgTabUnread(cs, activeBgId);
    shared.bgNotice = null;

    // Multi-background mode: jump cleanly to the active background tab's mapped workbench tab so auto-follow resumes
    const activeMapped = activeBgId ? findMappedWorkbenchTabForBgTab(cs, activeBgId) : null;
    if (activeMapped) {
      const { tab: mappedTab, bt: mappedBt } = activeMapped;
      mappedBt.autoSyncBg = true;
      mappedBt.bgManualPause = false;
      mappedBt.bgFollowDetached = false;
      setBrowserViewingBackground(cid, true, mappedTab.id);
      const wasServersDrawerOpen = Boolean(mappedBt.serversDrawerOpen);
      mappedBt.serversDrawerOpen = false;
      const needTabSwitch = cs.activeTabId !== mappedTab.id;
      if (needTabSwitch) {
        onLeavingActiveTab(cid, cs, cs.activeTabId, mappedTab.id);
        cs.activeTabId = mappedTab.id;
        cs.activeBrowserTabId = mappedTab.id;
      }
      updateBackgroundStatusIndicatorInPlace(cid);
      updateBrowserToolbarInPlace(cs, cid, { tabId: mappedTab.id, syncBounds: false });
      if (isVisibleWorkbenchForChat(cid)) {
        const slot = getChatSlot(cid);
        const paneEntry = slot?.browserPanes?.get(mappedTab.id) || null;
        const viewport = queryBrowserPane(cid, mappedTab.id, "[data-wb-browser-viewport]");
        const needForceBody =
          wasServersDrawerOpen ||
          !viewport ||
          viewport.getAttribute?.("data-wb-viewport-mode") === "empty" ||
          viewport.getAttribute?.("data-wb-viewport-mode") === "servers" ||
          paneEntry?.viewportMode === "empty" ||
          paneEntry?.viewportMode === "servers" ||
          (!paneEntry && (slot?.lastBrowserViewportMode === "empty" || slot?.lastBrowserViewportMode === "servers"));
        if (needTabSwitch) {
          renderWorkbenchShell({ forceBody: needForceBody });
        } else if (needForceBody) {
          renderWorkbenchShell({ forceBody: true });
        } else if (isNativeBrowser()) {
          syncNativeBrowserBounds({ force: true });
        } else {
          syncWebBgIframeBounds(cid);
        }
      }
      refreshBrowserWatchUi(cid, mappedTab.id);
      refreshBackgroundNoticeUi(cid);
      return true;
    }

    const tid = String(tabId || "").trim();
    const bt = tid && cs.browserTabs?.has(tid) ? cs.browserTabs.get(tid) : getActiveOrPendingBrowserTabState(cs);
    if (!bt) return false;
    bt.autoSyncBg = true;
    bt.bgManualPause = false;
    bt.bgFollowDetached = false;
    setBrowserViewingBackground(cid, true, bt.tabId);
    const wasServersDrawerOpen = Boolean(bt.serversDrawerOpen);
    bt.serversDrawerOpen = false;
    updateBackgroundStatusIndicatorInPlace(cid);
    updateBrowserToolbarInPlace(cs, cid, { tabId: bt.tabId, syncBounds: false });
    if (isVisibleWorkbenchForChat(cid)) {
      const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
      if (activeTab?.kind === "browser" && (!bt.tabId || activeTab.id === bt.tabId)) {
        const slot = getChatSlot(cid);
        const paneEntry = slot?.browserPanes?.get(activeTab.id) || null;
        const viewport = queryBrowserPane(cid, activeTab.id, "[data-wb-browser-viewport]");
        const needRerender =
          wasServersDrawerOpen ||
          !viewport ||
          viewport.getAttribute?.("data-wb-viewport-mode") === "empty" ||
          viewport.getAttribute?.("data-wb-viewport-mode") === "servers" ||
          paneEntry?.viewportMode === "empty" ||
          paneEntry?.viewportMode === "servers" ||
          (!paneEntry && (slot?.lastBrowserViewportMode === "empty" || slot?.lastBrowserViewportMode === "servers"));
        if (needRerender) {
          renderWorkbenchShell({ forceBody: true });
        } else if (isNativeBrowser()) {
          syncNativeBrowserBounds({ force: true });
        } else {
          syncWebBgIframeBounds(cid);
        }
      }
    }
    refreshBrowserWatchUi(cid, bt.tabId);
    return true;
  }

  function toggleBackgroundLiveSync(chatId, tabId = "") {
    const cid = chatId || wb.activeChatId;
    if (!cid) return false;
    const cs = wb.chatStates.get(cid);
    if (!cs) return false;
    const tid = String(tabId || "").trim();
    const bt = tid && cs.browserTabs?.has(tid) ? cs.browserTabs.get(tid) : getActiveOrPendingBrowserTabState(cs);
    if (!bt) return false;
    const b = bt.view;
    const shared = cs.browserShared;
    const activeBgId = String(shared?.activeBgTabId || "").trim();
    const activeMapped = activeBgId ? findMappedWorkbenchTabForBgTab(cs, activeBgId) : null;

    // 1. Paused, tab-follow-paused, or independent tab -> enable automatic live sync & resume following immediately
    if (bt.autoSyncBg === false || shared.bgTabFollowPaused) {
      // Multi-background mode: if another mapped tab owns activeBgTabId, jump to it without mutating
      // this tab's independent foreground or non-active bound state (prevents cross-tab overwriting/hijacking).
      if (activeMapped && activeMapped.tab.id !== bt.tabId) {
        return syncBackgroundToForeground(cid, activeMapped.tab.id);
      }
      shared.bgTabFollowPaused = false;
      bt.autoSyncBg = true;
      bt.bgManualPause = false;
      bt.bgFollowDetached = false;
      if (shared.bgUrl || activeBgId) {
        return syncBackgroundToForeground(cid, bt.tabId);
      }
      updateBackgroundStatusIndicatorInPlace(cid);
      return true;
    }

    // 2. Idle & viewing foreground while auto-sync is still on -> switch back to background page immediately
    if (!shared.bgBusy && !isViewingBackground(b) && (shared.bgUrl || activeBgId)) {
      return syncBackgroundToForeground(cid, bt.tabId);
    }

    // 3a. Pure background-mapped tab (no independent foreground URL): pause auto-following without blanking the page
    if (bt.boundBgTabId && !bt.url && isViewingBackground(b)) {
      shared.bgTabFollowPaused = true;
      updateBackgroundStatusIndicatorInPlace(cid);
      refreshBrowserWatchUi(cid, bt.tabId);
      return true;
    }

    // 3b. Hybrid / single-bg tab currently live-syncing -> pause auto-sync and return to foreground browsing
    bt.autoSyncBg = false;
    bt.bgManualPause = true;
    bt.bgFollowDetached = false;
    if (activeBgId) {
      shared.bgTabFollowPaused = true;
    }
    setBrowserViewingBackground(cid, false, bt.tabId);
    updateBackgroundStatusIndicatorInPlace(cid);
    updateBrowserToolbarInPlace(cs, cid, { tabId: bt.tabId, syncBounds: false });
    refreshBrowserWatchUi(cid, bt.tabId);

    if (!isNativeBrowser()) {
      syncWebBgIframeBounds(cid);
    }

    if (isVisibleWorkbenchForChat(cid)) {
      const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
      if (activeTab?.kind === "browser" && (!bt.tabId || activeTab.id === bt.tabId) && !bt.serversDrawerOpen) {
        if (!bt.url) {
          renderWorkbenchShell({ forceBody: true });
        } else if (isNativeBrowser()) {
          syncNativeBrowserBounds({ force: true });
        } else {
          const fgIframe = queryBrowserPane(cid, activeTab.id, "[data-wb-browser-iframe]");
          if (!fgIframe) {
            renderWorkbenchShell({ forceBody: true });
          }
        }
      }
    }
    return true;
  }

  function updateAgentBusyIndicatorInPlace(chatId, tabId = "") {
    if (!isVisibleWorkbenchForChat(chatId)) return;
    const cs = wb.chatStates.get(chatId);
    if (!cs) return;
    const shared = cs.browserShared;
    const applyBar = (bar) => {
      if (!bar) return;
      const busy = Boolean(shared.agentBusy);
      bar.classList.toggle("hidden", !busy);
      const lbl = bar.querySelector("[data-wb-agent-busy-text]");
      if (lbl && busy) {
        lbl.textContent = shared.agentActionLabel || "执行中...";
      }
      bar.title = busy ? `Agent 正在操作前景浏览器: ${shared.agentActionLabel || "执行中..."}` : "";
    };
    const tid = String(tabId || "").trim();
    if (tid) {
      applyBar(queryBrowserPane(chatId, tid, "[data-wb-agent-busy-bar]"));
      return;
    }
    const slot = getChatSlot(chatId);
    if (slot?.browserPanes && slot.browserPanes.size > 0) {
      for (const paneEntry of slot.browserPanes.values()) {
        applyBar(paneEntry.paneEl?.querySelector?.("[data-wb-agent-busy-bar]"));
      }
      return;
    }
    applyBar(queryBrowserPane(chatId, "", "[data-wb-agent-busy-bar]"));
  }

  function bindDevtoolsDrawer(chat, cs, paneEl, tabId = "") {
    const bt = tabId && cs.browserTabs?.has(tabId) ? cs.browserTabs.get(tabId) : getActiveOrPendingBrowserTabState(cs);
    const b = bt.view;
    const boundTabId = bt.tabId;
    const drawer = paneEl.querySelector("[data-wb-devtools-drawer]");
    if (!drawer) return;

    const bindToolbarEvents = () => {
      const tb = drawer.querySelector("[data-wb-devtools-toolbar]");
      if (!tb) return;

      tb.querySelectorAll("[data-dt-con-filter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          b.consoleFilter = btn.getAttribute("data-dt-con-filter") || "all";
          tb.querySelectorAll("[data-dt-con-filter]").forEach((x) => x.classList.toggle("active", x === btn));
          updateDevtoolsInPlace(chat.id, boundTabId);
        });
      });
      tb.querySelectorAll("[data-dt-net-filter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          b.networkFilter = btn.getAttribute("data-dt-net-filter") || "all";
          tb.querySelectorAll("[data-dt-net-filter]").forEach((x) => x.classList.toggle("active", x === btn));
          updateDevtoolsInPlace(chat.id, boundTabId);
        });
      });
      tb.querySelector("[data-dt-search]")?.addEventListener("input", (ev) => {
        if (b.devtoolsTab === "network") b.networkSearch = ev.target.value;
        else b.consoleSearch = ev.target.value;
        updateDevtoolsInPlace(chat.id, boundTabId);
      });
      tb.querySelector("[data-dt-clear]")?.addEventListener("click", async (ev) => {
        const scope = ev.currentTarget.getAttribute("data-dt-clear") || "console";
        if (scope === "network") b.networkLogs = [];
        else b.consoleLogs = [];
        updateDevtoolsInPlace(chat.id);
        try {
          await B.api(`/api/chats/${encodeURIComponent(chat.id)}/browser/${scope}`, { method: "DELETE" });
        } catch {}
      });
      tb.querySelector("[data-dt-quote-con]")?.addEventListener("click", () => {
        const errs = (b.consoleLogs || []).filter((c) => c.level === "error" || c.level === "warn").slice(-10);
        const target = errs.length ? errs : (b.consoleLogs || []).slice(-10);
        if (!target.length) {
          B.showToast("当前没有可引用的控制台日志");
          return;
        }
        const lines = target.map((c) => {
          const msg = redactSensitiveText(c.text || c.argsPreview || "", 1200);
          const head = `[${String(c.level || "log").toUpperCase()} ${B.fmtTime(c.ts)}] ${msg}`;
          return c.stack ? `${head}\n${redactSensitiveText(c.stack, 600)}` : head;
        });
        const safePage = redactSensitiveText(getDisplayedBrowserUrl(b) || "当前页面", 512);
        const block = `浏览器控制台报错（${safePage}）：\n\`\`\`text\n${lines.join("\n\n")}\n\`\`\`\n`;
        B.insertTextIntoChatComposer(chat.id, block);
        B.showToast("已将控制台报错引用到对话框");
      });
      tb.querySelector("[data-dt-quote-net]")?.addEventListener("click", () => {
        const block = formatFailedNetworkQuote(b);
        if (!block) {
          B.showToast("当前没有失败的网络请求");
          return;
        }
        B.insertTextIntoChatComposer(chat.id, block);
        B.showToast("已将网络异常引用到对话框");
      });
    };

    drawer.querySelectorAll("[data-dt-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextTab = btn.getAttribute("data-dt-tab") || "console";
        if (b.devtoolsTab === nextTab) return;
        b.devtoolsTab = nextTab;
        drawer.querySelectorAll("[data-dt-tab]").forEach((x) => x.classList.toggle("active", x === btn));
        const tb = drawer.querySelector("[data-wb-devtools-toolbar]");
        if (tb) {
          tb.innerHTML = renderDevtoolsToolbarHtml(b);
          bindToolbarEvents();
        }
        updateDevtoolsInPlace(chat.id, boundTabId);
      });
    });

    drawer.querySelector("[data-dt-close]")?.addEventListener("click", () => {
      b.devtoolsOpen = false;
      drawer.classList.add("hidden");
      paneEl.querySelector("[data-wb-browser-devtools]")?.classList.remove("active");
      paneEl.querySelector("[data-wb-browser-more-btn]")?.classList.toggle("active", Boolean(b.devtoolsOpen));
      scheduleNativeBrowserBoundsSync({ force: true, defer: true });
    });

    // Vertical resize handle for DevTools drawer
    const resizer = drawer.querySelector("[data-dt-resizer]");
    if (resizer && !resizer.dataset.bound) {
      resizer.dataset.bound = "1";
      resizer.addEventListener("mousedown", (ev) => {
        if (typeof wb.dragCleanup === "function") {
          wb.dragCleanup();
        }
        ev.preventDefault();
        const wrap = paneEl.querySelector(".wb-browser-wrap");
        const startY = ev.clientY;
        const startH = b.devtoolsHeight || 220;
        const maxH = Math.max(180, Math.floor((wrap?.clientHeight || window.innerHeight) * 0.55));
        resizer.classList.add("dragging");
        document.body.style.cursor = "row-resize";
        document.body.style.userSelect = "none";
        wb.isDraggingLayout = true;
        const iframes = paneEl.querySelectorAll("iframe");
        iframes.forEach((f) => (f.style.pointerEvents = "none"));
        syncWebBgIframeBounds(chat.id);
        postNative({ action: "setResizing", resizing: true }, chat.id);

        let active = true;
        const onMove = (me) => {
          if (!active) return;
          const delta = startY - me.clientY;
          b.devtoolsHeight = Math.max(130, Math.min(maxH, Math.round(startH + delta)));
          drawer.style.height = `${b.devtoolsHeight}px`;
          syncNativeBrowserBounds();
        };
        const finishDrag = () => {
          if (!active) return;
          active = false;
          resizer.classList.remove("dragging");
          document.body.style.cursor = "";
          document.body.style.userSelect = "";
          wb.isDraggingLayout = false;
          iframes.forEach((f) => (f.style.pointerEvents = ""));
          saveLS(LS_DEVTOOLS_H, b.devtoolsHeight);
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", finishDrag);
          window.removeEventListener("blur", finishDrag);
          if (wb.dragCleanup === finishDrag) {
            wb.dragCleanup = null;
          }
          postNative({ action: "setResizing", resizing: false }, chat.id);
          syncNativeBrowserBounds({ force: true });
        };
        wb.dragCleanup = finishDrag;
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", finishDrag);
        window.addEventListener("blur", finishDrag);
      });
    }

    bindToolbarEvents();
    updateDevtoolsInPlace(chat.id, boundTabId);
  }

  function updateBrowserToolbarInPlace(cs, chatId = "", { syncBounds = true, tabId = "" } = {}) {
    if (!cs) return;
    const tid = String(tabId || "").trim();
    const targetTab = tid
      ? cs.tabs.find((t) => t && t.id === tid && t.kind === "browser") || null
      : getActiveBrowserTab(cs);
    const bt = targetTab ? ensureBrowserTabState(cs, targetTab.id) : getActiveOrPendingBrowserTabState(cs);
    if (!bt) return;
    const b = bt.view;
    const displayedUrl = getDisplayedBrowserUrl(b);
    const displayedTitle = getDisplayedBrowserTitle(b);
    const displayedError = getDisplayedBrowserError(b);
    const native = isNativeBrowser();

    // Keep this specific browser tab's model title fresh even when it or its chat is in the background
    let updatedTabId = "";
    let updatedTabTitle = "";
    if (targetTab && (displayedTitle || displayedUrl)) {
      const nextTitle = (displayedTitle || shortUrlTitle(displayedUrl)).slice(0, 26);
      if (targetTab.title !== nextTitle) {
        targetTab.title = nextTitle;
        updatedTabId = targetTab.id;
        updatedTabTitle = nextTitle;
      }
    }

    const cid = chatId || wb.activeChatId;
    if (!cid || !isVisibleWorkbenchForChat(cid)) return;
    const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
    const slotEl = getChatSlotEl(cid);
    if (!slotEl) return;

    if (updatedTabId && updatedTabTitle) {
      const tabTitleEl = slotEl.querySelector(`[data-wb-tab="${CSS.escape(updatedTabId)}"] .wb-tab-title`);
      if (tabTitleEl) tabTitleEl.textContent = updatedTabTitle;
    }

    const targetTid = targetTab?.id || tid;
    const isTargetActive = Boolean(activeTab?.kind === "browser" && (!targetTid || activeTab.id === targetTid));
    const paneEl = targetTid ? getBrowserTabPaneEl(cid, targetTid) : null;
    if (!isTargetActive && !paneEl) return;

    const q = (sel) => (paneEl ? paneEl.querySelector(sel) : queryBrowserPane(cid, targetTid, sel));
    const qAll = (sel) => (paneEl ? paneEl.querySelectorAll(sel) : queryBrowserPaneAll(cid, targetTid, sel));

    const urlInput = q("[data-wb-browser-url]");
    if (urlInput && document.activeElement !== urlInput) {
      urlInput.value = displayedUrl || "";
    }
    if (native && targetTid && bt.nativeHideReason === "overlay") {
      const curSlot = getDisplayedBrowserSlot(b);
      const curBgId = curSlot === "background" ? getEffectiveBgTabIdForView(b) : "";
      if (bt.freezeFrame && !isFreezeFrameMatch(bt, bt.freezeFrame, curSlot, curBgId, displayedUrl)) {
        clearBrowserTabFreezeFrame(bt);
      }
      syncNativePlaceholderState(cid, targetTid, { mode: "overlay", url: displayedUrl });
    }
    const remoteNativeActive = isRemoteNativeStreamActive(bt);
    const showRemoteModeSeg = shouldShowRemoteModeSwitch(bt);
    const activePaneEntry = targetTid ? getBrowserTabPaneEntry(cid, targetTid) : null;
    const stageState = activePaneEntry?.remoteStage?.getState?.() || null;
    const accessibilityGranted = Boolean(
      stageState?.displayState?.accessibilityGranted ?? wb.remoteStream.displayState.accessibilityGranted,
    );
    const activeInputMode = stageState?.inputMode === "cgevent" ? "cgevent" : "appkit";
    const screenLockedNow = Boolean(
      stageState?.displayState?.screenLocked ?? wb.remoteStream.displayState.screenLocked,
    );
    const luActiveNow = Boolean(
      typeof window !== "undefined" && window.WorkbenchLockedUse?.getStatus?.()?.lockedUseActive,
    );
    const backBtn = q("[data-wb-nav='back']");
    const fwdBtn = q("[data-wb-nav='forward']");
    if (backBtn) backBtn.disabled = native || remoteNativeActive ? !getDisplayedBrowserCanGoBack(b) : !displayedUrl;
    if (fwdBtn) fwdBtn.disabled = native || remoteNativeActive ? !getDisplayedBrowserCanGoForward(b) : !displayedUrl;

    const remoteModeSeg = q("[data-wb-remote-mode-seg]");
    if (remoteModeSeg) {
      remoteModeSeg.classList.toggle("hidden", !showRemoteModeSeg);
      remoteModeSeg.querySelectorAll("[data-wb-remote-mode]").forEach((btn) => {
        const mode = btn.getAttribute("data-wb-remote-mode");
        const isAct = mode === "native" ? remoteNativeActive : !remoteNativeActive;
        btn.classList.toggle("active", isAct);
        btn.setAttribute("aria-checked", String(isAct));
      });
    }
    const imeBtn = q("[data-wb-remote-ime-btn]");
    if (imeBtn) {
      const imeOpen = Boolean(remoteNativeActive && stageState && !stageState.imeCollapsed);
      imeBtn.classList.toggle("hidden", !remoteNativeActive);
      imeBtn.classList.toggle("active", imeOpen);
      imeBtn.setAttribute("aria-pressed", String(imeOpen));
    }
    const moreRemoteGroup = q("[data-wb-more-remote-group]");
    if (moreRemoteGroup) {
      moreRemoteGroup.classList.toggle("hidden", !showRemoteModeSeg);
      moreRemoteGroup.querySelectorAll("[data-wb-more-remote-mode]").forEach((btn) => {
        const mode = btn.getAttribute("data-wb-more-remote-mode");
        const isAct = mode === "native" ? remoteNativeActive : !remoteNativeActive;
        btn.classList.toggle("active", isAct);
        btn.setAttribute("aria-checked", String(isAct));
        const iconEl = btn.querySelector(".wb-more-icon");
        if (iconEl) iconEl.innerHTML = isAct ? WB_SVG.check : "";
      });
    }
    const moreRemoteDivider = q("[data-wb-more-remote-divider]");
    if (moreRemoteDivider) {
      moreRemoteDivider.classList.toggle("hidden", !showRemoteModeSeg);
    }
    const moreInputGroup = q("[data-wb-more-input-group]");
    if (moreInputGroup) {
      moreInputGroup.classList.toggle("hidden", !(remoteNativeActive && accessibilityGranted));
      moreInputGroup.querySelectorAll("[data-wb-more-input-mode]").forEach((btn) => {
        const mode = btn.getAttribute("data-wb-more-input-mode");
        const isAct = mode === activeInputMode;
        btn.classList.toggle("active", isAct);
        btn.setAttribute("aria-checked", String(isAct));
        const iconEl = btn.querySelector(".wb-more-icon");
        if (iconEl) iconEl.innerHTML = isAct ? WB_SVG.check : "";
      });
    }
    const moreLockMacBtn = q("[data-wb-more-lock-mac]");
    if (moreLockMacBtn) {
      moreLockMacBtn.classList.toggle("hidden", !(remoteNativeActive && (luActiveNow || !screenLockedNow)));
    }
    const softLockBtn = q("[data-wb-softlock-btn]");
    if (softLockBtn) {
      softLockBtn.classList.toggle("active", Boolean(wb.remoteStream.displayState.softLockActive));
    }
    const softLockStateEl = q("[data-wb-softlock-state]");
    if (softLockStateEl) {
      softLockStateEl.classList.toggle("hidden", !wb.remoteStream.displayState.softLockActive);
    }

    const chat = getChatById(cid);
    const canInspect = canInspectDisplayedBrowser(chat, cs, targetTid);
    const inspectBtn = q("[data-wb-browser-inspect]");
    if (inspectBtn) {
      inspectBtn.classList.toggle("hidden", remoteNativeActive);
      inspectBtn.classList.toggle("active", Boolean(b.inspectMode));
      inspectBtn.disabled = !displayedUrl || !canInspect;
      inspectBtn.setAttribute("aria-pressed", String(Boolean(b.inspectMode)));
      inspectBtn.title = !displayedUrl
        ? native
          ? "选取元素：打开网页后可在页面点击元素并备注"
          : "选取元素：打开网页后可通过同源代理点选页面元素并备注"
        : remoteNativeActive
          ? "原生画面模式下暂不支持网页代理选元素，可切换至网页代理"
          : canInspect
            ? "选取元素：开启后在页面点击元素并备注，加入底部对话框"
            : "Web 模式下当前页面未通过同源代理加载，暂不支持选元素";
    }
    const moreBtn = q("[data-wb-browser-more-btn]");
    if (moreBtn) {
      moreBtn.classList.toggle("active", Boolean(b.devtoolsOpen));
    }
    const devtoolsBtn = q("[data-wb-browser-devtools]");
    if (devtoolsBtn) {
      devtoolsBtn.classList.toggle("active", Boolean(b.devtoolsOpen));
    }
    qAll("[data-wb-browser-snap]").forEach((btn) => {
      btn.disabled = !displayedUrl;
    });
    qAll("[data-wb-browser-external]").forEach((btn) => {
      btn.disabled = !displayedUrl;
    });

    const helperBar = q("[data-wb-browser-helper]");
    if (helperBar) {
      const wasHidden = helperBar.classList.contains("hidden");
      const msgEl = helperBar.querySelector("[data-wb-helper-msg]");
      const exitBtn = helperBar.querySelector("[data-wb-exit-inspect]");
      const defaultMsg = displayedError ? `加载失败：${displayedError}` : "";
      helperBar.setAttribute("data-default-msg", defaultMsg);
      if (b.inspectMode) {
        helperBar.classList.remove("hidden", "is-error");
        helperBar.classList.add("is-inspect");
        if (msgEl) {
          msgEl.textContent = "点击页面元素添加备注";
        }
        if (exitBtn) exitBtn.classList.remove("hidden");
      } else {
        helperBar.classList.remove("is-inspect");
        if (exitBtn) exitBtn.classList.add("hidden");
        if (defaultMsg) {
          helperBar.classList.remove("hidden");
          helperBar.classList.add("is-error");
          if (msgEl) msgEl.textContent = defaultMsg;
        } else {
          helperBar.classList.remove("is-error");
          helperBar.classList.add("hidden");
        }
      }
      if (syncBounds && isTargetActive && !b.serversDrawerOpen && helperBar.classList.contains("hidden") !== wasHidden) {
        syncNativeBrowserBounds();
      }
    }
  }

  function renderBrowserBody(chat, cs, tab, bodyEl, paneEntry = null) {
    if (paneEntry) destroyRemoteStageForPane(paneEntry);
    const bt = ensureBrowserTabState(cs, tab.id);
    const b = bt.view;
    const native = isNativeBrowser();
    const remoteNativeActive = isRemoteNativeStreamActive(bt);
    const showRemoteModeSeg = shouldShowRemoteModeSwitch(bt);
    const servers = getChatPreviewServers(chat, cs);
    const runningServers = servers.filter((s) => s.status === "running" || s.status === "starting");
    const urlResources = getChatResources(chat, cs).filter((r) => r.url);

    const boundDomain = getChatPreviewDomain(chat, cs);
    const boundUrl = getChatBoundPreviewUrl(chat, cs);
    const viewingBg = isViewingBackground(b);
    const displayedUrl = getDisplayedBrowserUrl(b);
    const displayedError = getDisplayedBrowserError(b);
    const displayedCanGoBack = getDisplayedBrowserCanGoBack(b);
    const displayedCanGoForward = getDisplayedBrowserCanGoForward(b);
    const liveBgEntry = !native ? getBgIframeEntry(chat.id, getEffectiveBgTabIdForView(b)) : null;
    const hasLiveWebBgIframe = Boolean(!native && !remoteNativeActive && viewingBg && liveBgEntry?.src);
    const iframeInfo = !native && !remoteNativeActive && displayedUrl ? buildIframeSrcForUrl(displayedUrl, servers) : { src: "", proxied: false, server: null };
    const canInspect = canInspectDisplayedBrowser(chat, cs, tab.id);

    const seenDropUrls = new Set();
    const dropdownItems = [];
    const pushDrop = (item) => {
      const key = String(item.url || "").replace(/\/+$/, "");
      if (!key || seenDropUrls.has(key)) return;
      seenDropUrls.add(key);
      dropdownItems.push(item);
    };
    if (b.bgUrl) {
      pushDrop({
        title: b.bgTitle || shortUrlTitle(b.bgUrl) || "后台自动化页面",
        url: b.bgUrl,
        badge: b.bgBusy ? (bt.autoSyncBg ? "实时同步中" : "后台运行中") : viewingBg ? "实时同步" : "后台页面",
        active: Boolean(b.bgBusy || viewingBg),
      });
    }
    if (b.url && viewingBg) {
      pushDrop({
        title: b.title || shortUrlTitle(b.url) || "前景页面",
        url: b.url,
        badge: "前景页面",
        active: false,
      });
    }
    if (boundUrl) {
      const boundActive = runningServers.some((s) => s.domain && s.domain.toLowerCase() === boundDomain.toLowerCase());
      pushDrop({
        title: boundDomain || "本对话专属域名",
        url: boundUrl,
        badge: boundActive ? "运行中" : "本对话域名",
        active: boundActive,
      });
    }
    for (const s of runningServers) {
      if (s.url) pushDrop({ title: s.label || s.domain || "本地服务", url: s.url, badge: "本地服务", active: true });
    }
    for (const r of urlResources) {
      pushDrop({ title: r.title || shortUrlTitle(r.url), url: r.url, badge: resourceKindLabel(r), active: false });
    }

    const defaultHelperText = displayedError ? `加载失败：${displayedError}` : "";
    const helperText = b.inspectMode
      ? "点击页面元素添加备注"
      : defaultHelperText;

    const viewportMode = remoteNativeActive
      ? "remote-native"
      : displayedUrl
        ? "live"
        : "empty";
    let viewportInner = "";
    if (remoteNativeActive) {
      viewportInner = `<div class="rbs-host" data-wb-remote-stage-host></div>`;
    } else if (!displayedUrl) {
      viewportInner = `
        <div class="wb-scroll" data-wb-browser-empty="1">
          <div class="wb-native-stage-placeholder" style="padding:18px 12px 14px;">
            <span style="color:var(--text-secondary);">${WB_SVG.browser}</span>
            <strong style="color:var(--text);font-size:13px;">输入网址或搜索</strong>
          </div>
        </div>`;
    } else if (native) {
      viewportInner = `
        <div class="wb-native-stage-placeholder" data-wb-native-placeholder>
          <img class="wb-native-freeze-img hidden" data-wb-freeze-img alt="" draggable="false" />
          <span class="wb-native-stage-label shimmer-text" data-wb-native-stage-label>原生浏览器视口同步中 (${esc(displayedUrl)})</span>
        </div>`;
    } else if (hasLiveWebBgIframe) {
      viewportInner = `
        <div class="wb-native-stage-placeholder" data-wb-bg-live-stage>
          <span class="shimmer-text">后台页面实时同步中 (${esc(displayedUrl)})</span>
        </div>`;
    } else {
      viewportInner = `<iframe class="wb-browser-iframe" data-wb-browser-iframe data-wb-chat-id="${esc(chat.id)}" data-wb-tab-id="${esc(tab.id)}" src="${esc(iframeInfo.src)}" allow="clipboard-read; clipboard-write"></iframe>`;
    }

    const dtCounts = getDevtoolsCounts(b);
    const dtBadgeNum = dtCounts.problemCount > 0 ? dtCounts.problemCount : dtCounts.consoleTotal + dtCounts.networkTotal;
    const bgPillPaused = isBgSyncPaused(b);
    const bgHasContext = Boolean(b.bgBusy || b.bgUrl || bgPillPaused);
    const bgPillInlineVisible = Boolean(b.bgBusy);
    const bgPillLive = !bgPillPaused && b.autoSyncBg !== false && Boolean(b.bgBusy || viewingBg);
    const bgPillBusy = !bgPillPaused && b.autoSyncBg !== false && Boolean(b.bgBusy);
    const bgPillLabel = formatBgPillLabel(b);
    const bgMenuLabel = formatBgMenuLabel(b);

    const initialStageState = paneEntry?.remoteStage?.getState?.() || null;
    const initialAccessibilityGranted = Boolean(
      initialStageState?.displayState?.accessibilityGranted ?? wb.remoteStream.displayState.accessibilityGranted,
    );
    const initialInputMode = initialStageState?.inputMode === "cgevent" ? "cgevent" : "appkit";
    const initialImeOpen = Boolean(remoteNativeActive && initialStageState && !initialStageState.imeCollapsed);
    const initialScreenLocked = Boolean(
      initialStageState?.displayState?.screenLocked ?? wb.remoteStream.displayState.screenLocked,
    );
    const initialLuActive = Boolean(
      typeof window !== "undefined" && window.WorkbenchLockedUse?.getStatus?.()?.lockedUseActive,
    );
    const showMoreLockMac = Boolean(remoteNativeActive && (initialLuActive || !initialScreenLocked));

    bodyEl.innerHTML = `
      <div class="wb-browser-wrap" data-wb-browser-tab-id="${esc(tab.id)}">
        <div class="wb-browser-bar-host">
          <div class="wb-browser-bar">
          <div class="wb-browser-nav-group">
            <button type="button" class="icon-btn" data-wb-nav="back" ${native || remoteNativeActive ? (!displayedCanGoBack ? "disabled" : "") : !displayedUrl ? "disabled" : ""} title="后退" aria-label="后退">${WB_SVG.back}</button>
            <button type="button" class="icon-btn" data-wb-nav="forward" ${native || remoteNativeActive ? (!displayedCanGoForward ? "disabled" : "") : !displayedUrl ? "disabled" : ""} title="前进" aria-label="前进">${WB_SVG.forward}</button>
            <button type="button" class="icon-btn" data-wb-nav="reload" title="刷新" aria-label="刷新">${WB_SVG.reload}</button>
          </div>

          <div class="wb-browser-url-wrap">
            <input type="text" class="wb-browser-url" data-wb-browser-url value="${esc(displayedUrl)}" placeholder="${esc(boundUrl || "搜索 Google 或输入网址...")}" spellcheck="false" />
            <button type="button" class="wb-browser-url-drop-btn" data-wb-url-drop-btn title="本对话域名、本地服务与会话链接" aria-label="快捷链接">${WB_SVG.chevDown}</button>
            <div class="wb-browser-dropdown hidden" data-wb-url-dropdown>
              ${
                dropdownItems.length
                  ? dropdownItems
                      .map(
                        (d) => `
                      <button type="button" class="wb-ov-menu-item" data-wb-pick-url="${esc(d.url)}">
                        <span class="wb-ov-item-icon">${d.active ? '<span class="wb-ov-status-dot is-active"></span>' : WB_SVG.browser}</span>
                        <div style="min-width:0;flex:1;">
                          <div class="truncate" style="font-size:12px;">${esc(d.title)}</div>
                          <div class="truncate mono muted" style="font-size:10.5px;">${esc(d.url)}</div>
                        </div>
                        <span class="tag">${esc(d.badge)}</span>
                      </button>`,
                      )
                      .join("")
                  : '<div class="muted" style="padding:10px;font-size:11.5px;text-align:center;">暂无快捷链接</div>'
              }
              <div class="wb-browser-dropdown-divider"></div>
              <button type="button" class="wb-ov-menu-item wb-browser-new-tab-item" data-wb-dropdown-new-browser-tab>
                <span class="wb-ov-item-icon">${WB_SVG.plus}</span>
                <span>新建空白浏览器标签</span>
              </button>
            </div>
          </div>

          <button
            type="button"
            class="wb-btn wb-bg-pill ${bgPillBusy ? "is-busy" : ""} ${bgPillLive ? "is-live" : ""} ${bgPillPaused ? "is-paused" : ""} ${bgPillInlineVisible ? "" : "hidden"}"
            data-wb-bg-pill
            data-wb-sync-bg
            ${bgHasContext ? "" : "disabled"}
            title="${esc(formatBgPillTitle(b))}"
            aria-label="${esc(bgPillLabel || "后台实时同步")}"
            aria-pressed="${String(bgPillLive)}"
          >
            <span class="wb-bg-dot ${bgPillLive ? "is-active" : ""}" data-wb-bg-dot></span>
            <span class="wb-bar-txt" data-wb-bg-pill-text>${esc(bgPillLabel)}</span>
          </button>
          <span
            class="wb-agent-busy-pill ${b.agentBusy ? "" : "hidden"}"
            data-wb-agent-busy-bar
            title="${esc(b.agentBusy ? `Agent 正在操作前景浏览器: ${b.agentActionLabel || "执行中..."}` : "")}"
          >
            <span class="wb-bg-dot is-active" aria-hidden="true"></span>
            <span class="wb-bar-txt truncate shimmer-text" data-wb-agent-busy-text>${esc(b.agentActionLabel || "执行中...")}</span>
          </span>

          ${
            !native
              ? `<div class="wb-remote-mode-seg ${showRemoteModeSeg ? "" : "hidden"}" data-wb-remote-mode-seg role="radiogroup" aria-label="浏览模式">
                  <button type="button" class="wb-remote-mode-btn ${remoteNativeActive ? "active" : ""}" data-wb-remote-mode="native" role="radio" aria-checked="${String(remoteNativeActive)}" title="实时查看并操控 Mac 原生浏览器画面">原生画面</button>
                  <button type="button" class="wb-remote-mode-btn ${!remoteNativeActive ? "active" : ""}" data-wb-remote-mode="proxy" role="radio" aria-checked="${String(!remoteNativeActive)}" title="通过同源网页代理浏览">网页代理</button>
                </div>`
              : ""
          }

          <div class="wb-browser-actions">
            <button type="button" class="wb-btn${b.inspectMode ? " active" : ""}${remoteNativeActive ? " hidden" : ""}" data-wb-browser-inspect ${!displayedUrl || !canInspect ? "disabled" : ""} title="${!displayedUrl ? (native ? "选取元素：打开网页后可在页面点击元素并备注" : "选取元素：打开网页后可通过同源代理点选页面元素并备注") : remoteNativeActive ? "原生画面模式下暂不支持网页代理选元素，可切换至网页代理" : canInspect ? "选取元素：开启后在页面点击元素并备注，加入底部对话框" : "Web 模式下当前页面未通过同源代理加载，暂不支持选元素"}" aria-label="选取元素" aria-pressed="${String(Boolean(b.inspectMode))}">${WB_SVG.inspect}</button>
            ${
              native
                ? `<div class="wb-softlock-wrap">
                    <button
                      type="button"
                      class="wb-btn wb-softlock-btn${wb.remoteStream.displayState.softLockActive ? " active" : ""}"
                      data-wb-softlock-btn
                      title="远程托管遮罩"
                      aria-label="远程托管遮罩"
                      aria-haspopup="menu"
                      aria-expanded="false"
                    >${WB_SVG.softLock}</button>
                    <div class="wb-browser-dropdown wb-softlock-menu hidden" data-wb-softlock-menu role="menu">
                      <div class="wb-softlock-menu-head">
                        <span class="wb-softlock-menu-title">远程托管遮罩</span>
                        <span class="wb-softlock-menu-state ${wb.remoteStream.displayState.softLockActive ? "" : "hidden"}" data-wb-softlock-state>已开启</span>
                      </div>
                      <button type="button" class="wb-ov-menu-item wb-more-item" data-wb-softlock-style="black" role="menuitem">
                        <span class="wb-more-label">纯黑遮罩</span>
                      </button>
                      <button type="button" class="wb-ov-menu-item wb-more-item" data-wb-softlock-style="wallpaper" role="menuitem">
                        <span class="wb-more-label">壁纸遮罩</span>
                      </button>
                    </div>
                  </div>`
                : `<button
                    type="button"
                    class="wb-btn wb-remote-ime-btn${initialImeOpen ? " active" : ""}${remoteNativeActive ? "" : " hidden"}"
                    data-wb-remote-ime-btn
                    title="键盘输入"
                    aria-label="展开或收起键盘输入栏"
                    aria-pressed="${String(initialImeOpen)}"
                  >${WB_SVG.keyboard}</button>`
            }
            <div class="wb-browser-more-wrap">
              <button
                type="button"
                class="wb-btn wb-browser-more-btn${b.devtoolsOpen ? " active" : ""}"
                data-wb-browser-more-btn
                title="${dtCounts.problemCount > 0 ? `更多操作（${dtCounts.problemCount} 项控制台/网络异常）` : "更多操作"}"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded="false"
              >
                ${WB_SVG.dotsH}
                <span class="wb-browser-more-dot ${dtCounts.problemCount > 0 ? "" : "hidden"}" data-wb-browser-more-dot aria-hidden="true"></span>
              </button>
              <div class="wb-browser-dropdown wb-browser-more-menu hidden" data-wb-browser-more-menu role="menu">
                ${
                  !native
                    ? `<div class="wb-browser-more-remote-group ${showRemoteModeSeg ? "" : "hidden"}" data-wb-more-remote-group>
                        <button type="button" class="wb-ov-menu-item wb-more-item ${remoteNativeActive ? "active" : ""}" data-wb-more-remote-mode="native" role="menuitemradio" aria-checked="${String(remoteNativeActive)}">
                          <span class="wb-more-icon">${remoteNativeActive ? WB_SVG.check : ""}</span>
                          <span class="wb-more-label">原生画面</span>
                        </button>
                        <button type="button" class="wb-ov-menu-item wb-more-item ${!remoteNativeActive ? "active" : ""}" data-wb-more-remote-mode="proxy" role="menuitemradio" aria-checked="${String(!remoteNativeActive)}">
                          <span class="wb-more-icon">${!remoteNativeActive ? WB_SVG.check : ""}</span>
                          <span class="wb-more-label">网页代理</span>
                        </button>
                      </div>
                      <div class="wb-browser-dropdown-divider ${showRemoteModeSeg ? "" : "hidden"}" data-wb-more-remote-divider></div>
                      <div class="wb-browser-more-input-group ${remoteNativeActive && initialAccessibilityGranted ? "" : "hidden"}" data-wb-more-input-group>
                        <button type="button" class="wb-ov-menu-item wb-more-item ${initialInputMode === "appkit" ? "active" : ""}" data-wb-more-input-mode="appkit" role="menuitemradio" aria-checked="${String(initialInputMode === "appkit")}">
                          <span class="wb-more-icon">${initialInputMode === "appkit" ? WB_SVG.check : ""}</span>
                          <span class="wb-more-label">标准点击</span>
                        </button>
                        <button type="button" class="wb-ov-menu-item wb-more-item ${initialInputMode === "cgevent" ? "active" : ""}" data-wb-more-input-mode="cgevent" role="menuitemradio" aria-checked="${String(initialInputMode === "cgevent")}">
                          <span class="wb-more-icon">${initialInputMode === "cgevent" ? WB_SVG.check : ""}</span>
                          <span class="wb-more-label">系统光标点击</span>
                        </button>
                        <div class="wb-browser-dropdown-divider"></div>
                      </div>
                      <button type="button" class="wb-ov-menu-item wb-more-item ${showMoreLockMac ? "" : "hidden"}" data-wb-more-lock-mac role="menuitem">
                        <span class="wb-more-icon">${WB_SVG.softLock}</span>
                        <span class="wb-more-label">锁定 Mac</span>
                      </button>`
                    : ""
                }
                <button type="button" class="wb-ov-menu-item wb-more-item ${b.devtoolsOpen ? "active" : ""}" data-wb-browser-devtools role="menuitem" title="展开 / 收起控制台与网络调试面板">
                  <span class="wb-more-icon">${WB_SVG.devtools}</span>
                  <span class="wb-more-label">控制台与网络</span>
                  <span class="wb-dt-badge ${dtCounts.problemCount > 0 ? "is-err" : ""} ${dtBadgeNum === 0 ? "hidden" : ""}" data-wb-devtools-badge>${dtBadgeNum > 99 ? "99+" : dtBadgeNum}</span>
                </button>
                <button type="button" class="wb-ov-menu-item wb-more-item" data-wb-browser-snap ${!displayedUrl ? "disabled" : ""} role="menuitem" title="截取当前页面并收录为本对话佐证">
                  <span class="wb-more-icon">${WB_SVG.camera}</span>
                  <span class="wb-more-label">截取页面佐证</span>
                </button>
                <button type="button" class="wb-ov-menu-item wb-more-item" data-wb-browser-external ${!displayedUrl ? "disabled" : ""} role="menuitem" title="在系统浏览器打开">
                  <span class="wb-more-icon">${WB_SVG.external}</span>
                  <span class="wb-more-label">在系统浏览器打开</span>
                </button>
                <button
                  type="button"
                  class="wb-ov-menu-item wb-more-item ${bgHasContext ? "" : "hidden"}"
                  data-wb-bg-menu-sync
                  data-wb-sync-bg
                  ${bgHasContext ? "" : "disabled"}
                  role="menuitem"
                  title="${esc(formatBgPillTitle(b))}"
                >
                  <span class="wb-more-icon"><span class="wb-bg-dot ${bgPillLive ? "is-active" : ""}" data-wb-bg-menu-dot></span></span>
                  <span class="wb-more-label" data-wb-bg-menu-label>${esc(bgMenuLabel)}</span>
                  <span class="wb-more-meta" data-wb-bg-menu-state>${esc(bgPillLabel)}</span>
                </button>
                <div class="wb-browser-dropdown-divider"></div>
                <button type="button" class="wb-ov-menu-item wb-more-item" data-wb-more-new-browser-tab role="menuitem" title="新建浏览器标签">
                  <span class="wb-more-icon">${WB_SVG.plus}</span>
                  <span class="wb-more-label">新建浏览器标签</span>
                </button>
              </div>
            </div>
          </div>
        </div>
        </div>

        <div class="wb-watch-slot hidden" data-wb-browser-watch-slot></div>
        <div class="wb-bg-notice-slot hidden" data-wb-bg-notice-slot></div>

        <div class="wb-browser-helper-bar ${b.inspectMode ? "is-inspect" : displayedError ? "is-error" : ""} ${helperText ? "" : "hidden"}" data-wb-browser-helper data-default-msg="${esc(defaultHelperText)}">
          <span class="truncate" data-wb-helper-msg>${esc(helperText)}</span>
          <button type="button" class="wb-helper-exit-btn ${b.inspectMode ? "" : "hidden"}" data-wb-exit-inspect title="退出选取元素">退出</button>
        </div>

        <div class="wb-browser-viewport" data-wb-browser-viewport data-wb-viewport-mode="${viewportMode}">
          ${viewportInner}
        </div>

        <section class="wb-devtools-drawer ${b.devtoolsOpen ? "" : "hidden"}" data-wb-devtools-drawer style="height:${b.devtoolsHeight || 220}px;">
          <div class="wb-devtools-resizer" data-dt-resizer title="拖拽调整控制台高度"></div>
          <div class="wb-devtools-head">
            <div class="wb-devtools-tabs">
              <button type="button" class="wb-devtools-tab ${b.devtoolsTab !== "network" ? "active" : ""}" data-dt-tab="console">
                <span>控制台 (${dtCounts.consoleTotal})</span>${dtCounts.errorCount > 0 ? `<span class="wb-dt-badge is-err">${dtCounts.errorCount}</span>` : ""}
              </button>
              <button type="button" class="wb-devtools-tab ${b.devtoolsTab === "network" ? "active" : ""}" data-dt-tab="network">
                <span>网络 (${dtCounts.networkTotal})</span>${dtCounts.failedNetCount > 0 ? `<span class="wb-dt-badge is-err">${dtCounts.failedNetCount}</span>` : ""}
              </button>
            </div>
            <button type="button" class="icon-btn" data-dt-close title="收起控制台" aria-label="收起控制台">${WB_SVG.close}</button>
          </div>
          <div class="wb-devtools-toolbar" data-wb-devtools-toolbar>${renderDevtoolsToolbarHtml(b)}</div>
          <div class="wb-devtools-list" data-wb-devtools-list></div>
        </section>
      </div>`;

    bindDevtoolsDrawer(chat, cs, bodyEl, tab.id);

    const urlInput = bodyEl.querySelector("[data-wb-browser-url]");
    const dropdown = bodyEl.querySelector("[data-wb-url-dropdown]");
    const moreBtn = bodyEl.querySelector("[data-wb-browser-more-btn]");
    const moreMenu = bodyEl.querySelector("[data-wb-browser-more-menu]");
    const softLockBtn = bodyEl.querySelector("[data-wb-softlock-btn]");
    const softLockMenu = bodyEl.querySelector("[data-wb-softlock-menu]");
    const iframe = bodyEl.querySelector("[data-wb-browser-iframe]");

    const closeMoreMenu = ({ syncBounds = false } = {}) => {
      const wasOpen = Boolean(moreMenu && !moreMenu.classList.contains("hidden"));
      moreMenu?.classList.add("hidden");
      moreBtn?.setAttribute("aria-expanded", "false");
      if (wasOpen && syncBounds) syncNativeBrowserBounds({ force: true });
      return wasOpen;
    };

    const closeSoftLockMenu = ({ syncBounds = false } = {}) => {
      const wasOpen = Boolean(softLockMenu && !softLockMenu.classList.contains("hidden"));
      softLockMenu?.classList.add("hidden");
      softLockBtn?.setAttribute("aria-expanded", "false");
      if (wasOpen && syncBounds) syncNativeBrowserBounds({ force: true });
      return wasOpen;
    };

    const navigateToUrl = (raw) => {
      const resolved = resolveBrowserInput(raw);
      const next = resolved.url;
      if (!next) {
        if (String(raw || "").trim()) B.showToast("仅支持有效的 http:// 或 https:// 网址", true);
        return;
      }
      const targetTitle = resolved.isSearch ? `${resolved.query} - Google` : shortUrlTitle(next);
      dropdown?.classList.add("hidden");
      closeMoreMenu({ syncBounds: false });
      closeSoftLockMenu({ syncBounds: false });
      if (urlInput) urlInput.value = next;

      // Remote native stream mode: navigate Mac WKWebView directly over WS without destroying stream
      if (!native && isRemoteNativeStreamActive(bt)) {
        const activePaneEntry = paneEntry || getBrowserTabPaneEntry(chat.id, tab.id);
        const sent = activePaneEntry?.remoteStage?.sendNav?.("goto", next);
        bt.serversDrawerOpen = false;
        tab.url = next;
        tab.title = normalizeStandardTabTitle("browser", targetTitle);
        if (isViewingBackground(b) && bt.boundBgTabId) {
          upsertLocalBgTab(
            cs,
            bt.boundBgTabId,
            { url: next, title: "", allowEmptyTitle: true, loading: true, error: "" },
            { makeActive: !cs.browserShared.activeBgTabId, touch: true },
          );
        } else {
          bt.url = next;
          bt.error = "";
          bt.loading = true;
        }
        updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id, syncBounds: false });
        renderTabBar(chat.id);
        if (!sent) {
          B.showToast("远程画面暂未连接，请稍后重试", true);
        }
        return;
      }
      if (isViewingBackground(b) && bt.boundBgTabId) {
        const bgTid = bt.boundBgTabId;
        const wasServersDrawerOpen = Boolean(bt.serversDrawerOpen);
        const wasEmptyStage = isBrowserTabPaneEmptyStage(chat.id, tab.id);
        bt.serversDrawerOpen = false;
        upsertLocalBgTab(
          cs,
          bgTid,
          { url: next, title: "", allowEmptyTitle: true, loading: true, error: "" },
          { makeActive: !cs.browserShared.activeBgTabId, touch: true },
        );
        tab.url = next;
        tab.title = normalizeStandardTabTitle("browser", targetTitle);
        if (native) {
          clearBrowserTabFreezeFrame(bt);
          if (bt.nativeHideReason === "overlay") {
            syncNativePlaceholderState(chat.id, tab.id, { mode: "overlay", url: next });
          }
          postNative({ action: "navigate", url: next, slot: "background", tabId: tab.id, bgTabId: bgTid }, chat.id);
        } else {
          const servers = getChatPreviewServers(chat, cs);
          const iframeInfo = buildIframeSrcForUrl(next, servers);
          const bgEntry = getOrCreateBgIframe(chat.id, bgTid);
          bgEntry.url = next;
          bgEntry.src = iframeInfo.src;
          bgEntry.proxied = Boolean(iframeInfo.proxied);
          bgEntry.serverId = iframeInfo.server?.id || "";
          bgEntry.iframe.src = iframeInfo.src;
          sendNavStateTelemetry(
            chat.id,
            { url: next, title: targetTitle, loading: true },
            { source: "background", tabId: bgTid },
          );
        }
        updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id, syncBounds: false });
        renderTabBar(chat.id);
        const hasFallbackFgIframe = Boolean(!native && queryBrowserPane(chat.id, tab.id, "[data-wb-browser-iframe]"));
        if (wasServersDrawerOpen || wasEmptyStage || hasFallbackFgIframe) {
          renderWorkbenchShell({ forceBody: true });
        } else if (native) {
          syncNativeBrowserBounds({ force: true });
        } else {
          syncWebBgIframeBounds(chat.id);
        }
        return;
      }
      const hasMultiBg = Boolean(cs.browserShared?.bgTabs instanceof Map && cs.browserShared.bgTabs.size > 0);
      const canAutoAdoptBgOnSameUrl = !hasMultiBg && (bt.autoSyncBg !== false || Boolean(bt.bgManualPause));
      const curBgUrl = normalizeNavUrl(b.bgUrl || "");
      if (canAutoAdoptBgOnSameUrl && curBgUrl && next === curBgUrl) {
        syncBackgroundToForeground(chat.id, tab.id);
        return;
      }
      setBrowserViewingBackground(chat.id, false, tab.id);
      if (b.bgBusy) {
        if (bt.autoSyncBg) {
          bt.autoSyncBg = false;
          bt.bgManualPause = true;
        }
        bt.bgFollowDetached = false;
      } else if (bt.autoSyncBg) {
        bt.bgFollowDetached = true;
      }
      bt.url = next;
      bt.error = "";
      bt.serversDrawerOpen = false;
      bt.navNonce++;
      tab.url = next;
      tab.title = normalizeStandardTabTitle("browser", targetTitle);
      if (native) {
        navigateNativeIfNeeded(chat.id, next, { force: true, tabId: tab.id });
      } else {
        syncWebBgIframeBounds(chat.id);
        sendNavStateTelemetry(
          chat.id,
          { url: next, title: targetTitle, loading: true },
          { source: "foreground", tabId: tab.id },
        );
      }
      renderWorkbenchShell({ forceBody: true });
    };

    bodyEl.querySelectorAll("[data-wb-sync-bg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        dropdown?.classList.add("hidden");
        const closedMore = closeMoreMenu({ syncBounds: false });
        toggleBackgroundLiveSync(chat.id, tab.id);
        if (closedMore) syncNativeBrowserBounds({ force: true });
      });
    });

    bodyEl.querySelector("[data-wb-dropdown-new-browser-tab]")?.addEventListener("click", () => {
      dropdown?.classList.add("hidden");
      openWorkbenchTab(chat.id, { kind: "browser", title: "浏览器", newTab: true }, { replaceLauncher: false });
    });

    bodyEl.querySelector("[data-wb-more-new-browser-tab]")?.addEventListener("click", () => {
      closeMoreMenu({ syncBounds: false });
      openWorkbenchTab(chat.id, { kind: "browser", title: "浏览器", newTab: true }, { replaceLauncher: false });
    });

    moreBtn?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const willOpen = Boolean(moreMenu?.classList.contains("hidden"));
      closeSlotDropdowns(chat.id, { exceptEl: willOpen ? moreMenu : null, syncBounds: false });
      moreMenu?.classList.toggle("hidden", !willOpen);
      moreBtn.setAttribute("aria-expanded", String(willOpen));
      syncNativeBrowserBounds({ force: true });
    });

    softLockBtn?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const willOpen = Boolean(softLockMenu?.classList.contains("hidden"));
      closeSlotDropdowns(chat.id, { exceptEl: willOpen ? softLockMenu : null, syncBounds: false });
      softLockMenu?.classList.toggle("hidden", !willOpen);
      softLockBtn.setAttribute("aria-expanded", String(willOpen));
      syncNativeBrowserBounds({ force: true });
    });

    bodyEl.querySelectorAll("[data-wb-softlock-style]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const style = btn.getAttribute("data-wb-softlock-style") === "wallpaper" ? "wallpaper" : "black";
        closeSoftLockMenu({ syncBounds: true });
        void triggerDesktopSoftLock(style);
      });
    });

    const switchRemoteViewMode = (rawMode) => {
      const nextMode = rawMode === "native" ? "native" : "proxy";
      const currentlyNative = isRemoteNativeStreamActive(bt);
      if ((nextMode === "native") === currentlyNative && bt.remoteViewMode === nextMode) return;
      bt.remoteViewMode = nextMode;
      if (nextMode === "native") {
        wb.remoteStream.everEnabled = true;
        bt.serversDrawerOpen = false;
      } else {
        const activePaneEntry = paneEntry || getBrowserTabPaneEntry(chat.id, tab.id);
        destroyRemoteStageForPane(activePaneEntry);
      }
      renderWorkbenchShell({ forceBody: true });
    };

    bodyEl.querySelectorAll("[data-wb-remote-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchRemoteViewMode(btn.getAttribute("data-wb-remote-mode"));
      });
    });

    bodyEl.querySelectorAll("[data-wb-more-remote-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        closeMoreMenu({ syncBounds: false });
        switchRemoteViewMode(btn.getAttribute("data-wb-more-remote-mode"));
      });
    });

    bodyEl.querySelector("[data-wb-remote-ime-btn]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeMoreMenu({ syncBounds: false });
      const activePaneEntry = paneEntry || getBrowserTabPaneEntry(chat.id, tab.id);
      activePaneEntry?.remoteStage?.toggleIme?.();
    });

    bodyEl.querySelectorAll("[data-wb-more-input-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        closeMoreMenu({ syncBounds: false });
        const mode = btn.getAttribute("data-wb-more-input-mode") === "cgevent" ? "cgevent" : "appkit";
        const activePaneEntry = paneEntry || getBrowserTabPaneEntry(chat.id, tab.id);
        activePaneEntry?.remoteStage?.setInputMode?.(mode);
      });
    });

    bodyEl.querySelector("[data-wb-more-lock-mac]")?.addEventListener("click", async () => {
      closeMoreMenu({ syncBounds: false });
      const activePaneEntry = paneEntry || getBrowserTabPaneEntry(chat.id, tab.id);
      const stage = activePaneEntry?.remoteStage || null;
      stage?.markManualLock?.();
      const lu = typeof window !== "undefined" ? window.WorkbenchLockedUse : null;
      const luStatus = lu?.getStatus?.();
      if (luStatus?.lockedUseActive && typeof lu?.requestRelock === "function") {
        try {
          const res = await lu.requestRelock("manual_lock_mac");
          if (!res || res.ok === false) {
            stage?.clearManualLock?.();
            B?.showToast?.(String(res?.error || "锁定 Mac 失败"), true);
          }
        } catch (err) {
          stage?.clearManualLock?.();
          B?.showToast?.(String(err?.message || err || "锁定 Mac 失败"), true);
        }
      } else {
        const res = await stage?.sendSoftLock?.("lock_mac");
        if (res && res.ok === false) {
          stage?.clearManualLock?.();
        }
      }
    });

    urlInput?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        if (ev.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        navigateToUrl(urlInput.value);
      } else if (ev.key === "Escape") {
        dropdown?.classList.add("hidden");
        closeMoreMenu({ syncBounds: false });
        syncNativeBrowserBounds({ force: true });
      }
    });

    bodyEl.querySelector("[data-wb-url-drop-btn]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const willOpen = Boolean(dropdown?.classList.contains("hidden"));
      closeSlotDropdowns(chat.id, { exceptEl: willOpen ? dropdown : null, syncBounds: false });
      dropdown?.classList.toggle("hidden", !willOpen);
      syncNativeBrowserBounds({ force: true });
    });

    bodyEl.querySelectorAll("[data-wb-pick-url]").forEach((btn) => {
      btn.addEventListener("click", () => {
        navigateToUrl(btn.getAttribute("data-wb-pick-url"));
      });
    });

    const getActiveWebIframe = () =>
      isViewingBackground(b)
        ? getBgIframeEntry(chat.id, getEffectiveBgTabIdForView(b))?.iframe || bodyEl.querySelector("[data-wb-browser-iframe]")
        : bodyEl.querySelector("[data-wb-browser-iframe]");

    const syncWebIframeLocationAfterNav = () => {
      if (wb.chatStates.get(chat.id) !== cs || !cs.browserTabs.has(tab.id)) return;
      const targetIframe = getActiveWebIframe();
      if (!targetIframe) return;
      const decodedUrl = extractProxiedUrlFromIframe(targetIframe);
      let docTitle = "";
      try {
        if (targetIframe.contentDocument?.title) docTitle = String(targetIframe.contentDocument.title).trim();
      } catch {}
      if (!decodedUrl && !docTitle) return;
      if (isViewingBackground(b)) {
        const bgTid = getEffectiveBgTabIdForView(b) || "bg-1";
        const bgEntry = getBgIframeEntry(chat.id, bgTid);
        const shared = cs.browserShared;
        const isMultiBg = Boolean(shared.bgTabs instanceof Map && shared.bgTabs.size > 0);
        const existingBg = shared.bgTabs?.get(bgTid) || null;
        const prevBgUrl = bgEntry?.url || (isMultiBg ? existingBg?.url || "" : shared.bgUrl || "");
        const prevBgTitle = isMultiBg ? existingBg?.title || "" : existingBg?.title || shared.bgTitle || "";
        if (decodedUrl === prevBgUrl && (!docTitle || docTitle === prevBgTitle)) return;
        if (bgEntry && decodedUrl) bgEntry.url = decodedUrl;
        const effectiveUrl = decodedUrl || prevBgUrl;
        const effectiveTitle = docTitle || (decodedUrl && decodedUrl !== prevBgUrl ? shortUrlTitle(decodedUrl) : prevBgTitle || shortUrlTitle(effectiveUrl));
        if (shared.bgTabs instanceof Map && shared.bgTabs.has(bgTid)) {
          const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
          upsertLocalBgTab(
            cs,
            bgTid,
            { ...(effectiveUrl ? { url: effectiveUrl } : {}), ...(effectiveTitle ? { title: effectiveTitle } : {}), loading: false },
            { makeActive: false },
          );
          reconcileBackgroundWorkbenchTabs(chat.id, {
            activeCommand: false,
            prevActiveBgTabId,
            allowAutoFollowSwitch: false,
          });
        } else {
          if (decodedUrl) shared.bgUrl = decodedUrl;
          if (effectiveTitle) shared.bgTitle = effectiveTitle;
          shared.bgLoading = false;
          shared.bgUpdatedAt = Date.now();
          applyBackgroundUpdateToBrowserTabs(chat.id, { activeCommand: false });
        }
        if (effectiveUrl) {
          sendNavStateTelemetry(
            chat.id,
            { url: effectiveUrl, title: effectiveTitle, loading: false },
            { source: "background", ...(isMultiBg || shared.bgTabs?.has(bgTid) ? { tabId: bgTid } : {}) },
          );
        }
        return;
      }
      const prevUrl = bt.url;
      if ((!decodedUrl || decodedUrl === prevUrl) && (!docTitle || docTitle === bt.title)) return;
      if (decodedUrl) {
        bt.url = decodedUrl;
        bt.error = "";
        tab.url = decodedUrl;
      }
      if (docTitle) {
        bt.title = docTitle;
      } else if (decodedUrl && decodedUrl !== prevUrl) {
        bt.title = shortUrlTitle(decodedUrl);
      }
      bt.loading = false;
      updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id, syncBounds: false });
      if (bt.url) {
        sendNavStateTelemetry(
          chat.id,
          { url: bt.url, title: bt.title || shortUrlTitle(bt.url), loading: false },
          { source: "foreground", tabId: tab.id },
        );
      }
    };

    bodyEl.querySelectorAll("[data-wb-nav]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.getAttribute("data-wb-nav");
        if (native) {
          const navTarget = getNativeCommandSlotAndTab(bt, tab.id);
          postNative(
            {
              action: act,
              slot: navTarget.slot,
              tabId: navTarget.tabId,
              ...(navTarget.slot === "background" ? { bgTabId: navTarget.bgTabId } : {}),
            },
            chat.id,
          );
        } else if (isRemoteNativeStreamActive(bt)) {
          const activePaneEntry = paneEntry || getBrowserTabPaneEntry(chat.id, tab.id);
          activePaneEntry?.remoteStage?.sendNav?.(act);
        } else {
          const targetIframe = getActiveWebIframe();
          if (targetIframe) {
            const reloadFallback = () => {
              const curDisplayed = getDisplayedBrowserUrl(b);
              const refreshedSrc = curDisplayed ? buildIframeSrcForUrl(curDisplayed, getChatPreviewServers(chat, cs))?.src : "";
              targetIframe.src = refreshedSrc || targetIframe.src;
            };
            try {
              if (act === "back") {
                targetIframe.contentWindow?.history?.back();
                syncWebIframeLocationAfterNav();
                setTimeout(syncWebIframeLocationAfterNav, 80);
              } else if (act === "forward") {
                targetIframe.contentWindow?.history?.forward();
                syncWebIframeLocationAfterNav();
                setTimeout(syncWebIframeLocationAfterNav, 80);
              } else if (act === "reload") {
                if (typeof targetIframe.contentWindow?.location?.reload === "function") {
                  targetIframe.contentWindow.location.reload();
                } else {
                  reloadFallback();
                }
              }
            } catch {
              if (act === "reload") reloadFallback();
            }
          }
        }
      });
    });

    const sendIframeInspect = (enabled, targetIframe = null) => {
      const f = targetIframe || getActiveWebIframe();
      if (!f?.contentWindow) return;
      try {
        f.contentWindow.postMessage({ type: "workbench-inspect-mode", enabled: Boolean(enabled) }, window.location.origin);
      } catch {}
    };

    if (iframe) {
      iframe.addEventListener("load", () => {
        if (wb.chatStates.get(chat.id) !== cs || !cs.browserTabs.has(tab.id)) return;
        if (!iframe.parentNode || String(iframe.getAttribute?.("src") || iframe.src || "") === "about:blank") return;
        if (paneEntry?.savedIframeScroll?.iframe === iframe) {
          paneEntry.savedIframeScroll = null;
        }
        const decodedUrl = extractProxiedUrlFromIframe(iframe);
        let docTitle = "";
        try {
          if (iframe.contentDocument?.title) docTitle = String(iframe.contentDocument.title).trim();
        } catch {}
        if (isViewingBackground(b)) {
          const bgTid = getEffectiveBgTabIdForView(b);
          const bgRec = bgTid ? cs.browserShared?.bgTabs?.get(bgTid) || null : null;
          const prevBgUrl = bgRec?.url || getDisplayedBrowserUrl(b);
          const bgUrl = decodedUrl || prevBgUrl;
          const bgTitle =
            docTitle ||
            (decodedUrl && decodedUrl !== prevBgUrl
              ? shortUrlTitle(decodedUrl)
              : bgRec?.title || shortUrlTitle(bgUrl));
          if (bgTid && cs.browserShared?.bgTabs?.has(bgTid)) {
            upsertLocalBgTab(cs, bgTid, { url: bgUrl, title: bgTitle, loading: false }, { makeActive: false });
            if (bgUrl) tab.url = bgUrl;
            const nextTabTitle = normalizeStandardTabTitle("browser", bgTitle || shortUrlTitle(bgUrl));
            if (tab.title !== nextTabTitle) {
              tab.title = nextTabTitle;
              renderTabBar(chat.id);
            }
          }
          updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id, syncBounds: false });
          if (bt.inspectMode && cs.activeTabId === tab.id) {
            sendIframeInspect(true, iframe);
          }
          return;
        }
        const prevUrl = bt.url;
        if (decodedUrl) {
          bt.url = decodedUrl;
          bt.error = "";
          tab.url = decodedUrl;
        }
        const title =
          docTitle ||
          (decodedUrl && decodedUrl !== prevUrl
            ? shortUrlTitle(decodedUrl)
            : bt.title || shortUrlTitle(bt.url));
        bt.title = title;
        bt.loading = false;
        updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id, syncBounds: false });
        sendNavStateTelemetry(
          chat.id,
          { url: bt.url, title, loading: false },
          { source: "foreground", tabId: tab.id },
        );
        if (bt.inspectMode && !isViewingBackground(b) && cs.activeTabId === tab.id) {
          sendIframeInspect(true, iframe);
        }
      });
    }

    bodyEl.querySelector("[data-wb-browser-devtools]")?.addEventListener("click", () => {
      closeMoreMenu({ syncBounds: false });
      bt.devtoolsOpen = !bt.devtoolsOpen;
      const drawer = bodyEl.querySelector("[data-wb-devtools-drawer]");
      drawer?.classList.toggle("hidden", !bt.devtoolsOpen);
      bodyEl.querySelector("[data-wb-browser-devtools]")?.classList.toggle("active", bt.devtoolsOpen);
      moreBtn?.classList.toggle("active", Boolean(bt.devtoolsOpen));
      if (bt.devtoolsOpen) {
        void hydrateTelemetryIfNeeded(chat.id);
        updateDevtoolsInPlace(chat.id, tab.id);
      }
      scheduleNativeBrowserBoundsSync({ force: true, defer: true });
    });

    const applyInspectToggle = (nextEnabled, { showToast = false } = {}) => {
      bt.inspectMode = Boolean(nextEnabled);
      if (native) {
        const navTarget = getNativeCommandSlotAndTab(bt, tab.id);
        postNative(
          {
            action: "setInspectMode",
            enabled: bt.inspectMode,
            slot: navTarget.slot,
            tabId: navTarget.tabId,
            ...(navTarget.slot === "background" ? { bgTabId: navTarget.bgTabId } : {}),
          },
          chat.id,
        );
      } else {
        sendIframeInspect(bt.inspectMode);
      }
      updateBrowserToolbarInPlace(cs, chat.id, { tabId: tab.id });
      if (showToast && bt.inspectMode) {
        B.showToast("选取元素已开启：请在页面中点击元素并填写备注");
      }
    };

    bodyEl.querySelector("[data-wb-browser-inspect]")?.addEventListener("click", () => {
      if (!canInspectDisplayedBrowser(chat, cs, tab.id)) return;
      closeMoreMenu({ syncBounds: true });
      applyInspectToggle(!bt.inspectMode, { showToast: true });
    });

    bodyEl.querySelector("[data-wb-exit-inspect]")?.addEventListener("click", () => {
      if (!bt.inspectMode) return;
      applyInspectToggle(false);
    });

    bodyEl.querySelectorAll("[data-wb-browser-external]").forEach((btn) => {
      btn.addEventListener("click", () => {
        closeMoreMenu({ syncBounds: true });
        const safeUrl = normalizeNavUrl(getDisplayedBrowserUrl(b));
        if (!safeUrl) {
          B.showToast("仅支持在外部打开 http:// 或 https:// 网址", true);
          return;
        }
        if (native) {
          const navTarget = getNativeCommandSlotAndTab(bt, tab.id);
          postNative(
            {
              action: "openExternal",
              url: safeUrl,
              slot: navTarget.slot,
              tabId: navTarget.tabId,
              ...(navTarget.slot === "background" ? { bgTabId: navTarget.bgTabId } : {}),
            },
            chat.id,
          );
        } else {
          window.open(safeUrl, "_blank", "noopener");
        }
      });
    });

    bodyEl.querySelectorAll("[data-wb-browser-snap]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        closeMoreMenu({ syncBounds: true });
        const snapUrl = getDisplayedBrowserUrl(b);
        const snapTitle = getDisplayedBrowserTitle(b);
        const slotName = getDisplayedBrowserSlot(b);
        if (!snapUrl) return;
        btn.disabled = true;
        try {
          if (native) {
            const reqId = `snap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const snapRes = await new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                wb.pendingSnapshots.delete(reqId);
                reject(new Error("原生截图超时"));
              }, 10000);
              wb.pendingSnapshots.set(reqId, { resolve, reject, timer });
              const navTarget = getNativeCommandSlotAndTab(bt, tab.id);
              postNative(
                {
                  action: "captureSnapshot",
                  requestId: reqId,
                  slot: navTarget.slot,
                  tabId: navTarget.tabId,
                  ...(navTarget.slot === "background" ? { bgTabId: navTarget.bgTabId } : {}),
                },
                chat.id,
              );
            });
            const saved = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/resources`, {
              method: "POST",
              body: JSON.stringify({
                kind: "evidence",
                title: snapRes.title ? `截图 · ${snapRes.title}` : `页面截图 · ${shortUrlTitle(snapUrl)}`,
                url: snapRes.url || snapUrl,
                dataBase64: snapRes.dataBase64,
                name: `snapshot-${Date.now()}.png`,
                mimeType: "image/png",
                summary: `页面快照: ${snapRes.url || snapUrl}`,
              }),
            });
            if (Array.isArray(saved.resources)) cs.resourcesList = saved.resources;
            B.showToast("已截取页面快照并收录到会话资源");
            refreshOverviewIfCurrent(chat.id);
          } else {
            B.showToast("正在生成 Chrome 页面快照...");
            const vp = bodyEl.querySelector("[data-wb-browser-viewport]");
            const r = vp?.getBoundingClientRect();
            const { fetchUrl } = resolveSnapshotTargetUrl(chat, cs, snapUrl);
            const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/browser/snapshot`, {
              method: "POST",
              body: JSON.stringify({
                url: fetchUrl || snapUrl,
                width: Math.max(800, Math.round(r?.width || 1280)),
                height: Math.max(600, Math.round(r?.height || 800)),
                title: snapTitle || `页面快照 · ${shortUrlTitle(snapUrl)}`,
              }),
            });
            if (Array.isArray(res.resources)) cs.resourcesList = res.resources;
            B.showToast("已生成页面快照并收录为佐证");
            refreshOverviewIfCurrent(chat.id);
            if (res.resource) openResourceItem(chat.id, res.resource);
          }
        } catch (err) {
          B.showToast(`截图失败: ${err.message}`, true);
        } finally {
          btn.disabled = false;
        }
      });
    });

    // Hydrate active browser watches on initial pane render and mount the calm monochrome watch bar
    const watchUi = typeof window !== "undefined" ? window.WorkbenchBrowserWatchUI : null;
    if (
      watchUi &&
      Array.isArray(chat?.activeBrowserWatches) &&
      chat.activeBrowserWatches.length > 0 &&
      !(watchUi.getActiveWatches?.(chat.id)?.length > 0) &&
      !wb.liveWatchTouchedChats.has(chat.id)
    ) {
      watchUi.setWatches?.(chat.id, chat.activeBrowserWatches);
    }
    refreshBrowserWatchUi(chat.id, tab.id);
    refreshBackgroundNoticeUi(chat.id, tab.id);

    // Attach per-pane ResizeObserver to viewport for native WKWebView and Web live bg iframe bounds tracking
    const viewport = bodyEl.querySelector("[data-wb-browser-viewport]");
    const slot = getChatSlot(chat.id);
    if (paneEntry) {
      paneEntry.viewportMode = viewportMode;
    }
    if (slot) {
      slot.lastBrowserViewportMode = viewportMode;
    }
    if (viewport) {
      if (paneEntry) disconnectBrowserResizeObserverForPane(paneEntry);
      else disconnectBrowserResizeObserverForSlot(slot);
      if (typeof ResizeObserver !== "undefined" && (paneEntry || slot)) {
        const ro = new ResizeObserver(() => {
          if (isVisibleWorkbenchForChat(chat.id) && cs.activeTabId === tab.id) {
            syncNativeBrowserBounds();
          }
        });
        ro.observe(viewport);
        if (paneEntry) paneEntry.resizeObserver = ro;
        else slot.browserResizeObserver = ro;
      }
    }
    if (native) {
      if (displayedUrl && !bt.serversDrawerOpen) {
        if (bt.nativeHideReason === "overlay") {
          syncNativePlaceholderState(chat.id, tab.id, { mode: "overlay", url: displayedUrl });
        }
        if (getDisplayedBrowserSlot(b) === "foreground") {
          navigateNativeIfNeeded(chat.id, displayedUrl, { tabId: tab.id });
        }
        scheduleNativeBrowserBoundsSync({ force: true, defer: true });
      } else {
        hideNativeBrowserImmediately(chat.id);
      }
    } else if (remoteNativeActive) {
      const activePaneEntry = paneEntry || getBrowserTabPaneEntry(chat.id, tab.id);
      if (activePaneEntry) {
        mountOrUpdateRemoteStageForPane(chat, cs, tab, activePaneEntry, bodyEl);
      }
      syncWebBgIframeBounds(chat.id);
    } else {
      syncWebBgIframeBounds(chat.id);
    }
  }

  // ==================== View 8: Members Tab ====================

  function renderTerminalBody(chat, cs, bodyEl) {
    const cwd = getPrimaryCwd(chat, cs);
    const hasMultiWs = cs.workspaces && cs.workspaces.length > 1;
    bodyEl.innerHTML = `
      <div class="wb-terminal-wrap">
        ${
          hasMultiWs
            ? `<div class="wb-subbar">
                 <div class="wb-subbar-left">${renderWorkspaceSwitcherHtml(cs)}</div>
               </div>`
            : ""
        }
        <div class="wb-terminal-host" data-wb-terminal-host></div>
      </div>`;

    bodyEl.querySelector("[data-wb-ws-select]")?.addEventListener("change", (ev) => {
      cs.selectedCwd = ev.target.value;
      renderWorkbenchShell({ forceBody: true });
    });

    const hostEl = bodyEl.querySelector("[data-wb-terminal-host]");
    if (!hostEl) return;

    if (!window.WorkbenchTerminalTab || typeof window.WorkbenchTerminalTab.mount !== "function") {
      if (typeof B?.ensureLazyGroup === "function" && !hostEl.dataset?.wbTermLoading) {
        if (hostEl.dataset) hostEl.dataset.wbTermLoading = "1";
        hostEl.innerHTML = '<div class="wb-empty"><span>正在加载终端组件...</span></div>';
        void B.ensureLazyGroup("terminal").then((res) => { if (hostEl.dataset) delete hostEl.dataset.wbTermLoading; if (res?.loaded && hostEl.isConnected) renderWorkbenchShell({ forceBody: true }); else hostEl.innerHTML = '<div class="wb-empty"><span>终端组件尚未加载（<code>terminal-tab.js</code>）</span></div>'; });
        return;
      }
      hostEl.innerHTML = '<div class="wb-empty"><span>终端组件尚未加载（<code>terminal-tab.js</code>）</span></div>';
      return;
    }

    const slot = getChatSlot(chat.id);
    if (slot) slot.mountedTerminalHost = hostEl;
    window.WorkbenchTerminalTab.mount(hostEl, {
      chatId: chat.id,
      cwd,
      api: B.api,
      showToast: B.showToast,
      onQuoteToChat: (text) => {
        if (!text) return;
        B.insertTextIntoChatComposer(chat.id, text);
        B.showToast("已将终端输出引用到对话框");
      },
    });
  }

  function getSubRoleMembers(chat) {
    if (typeof B?.getChatSubRoleMembers === "function") return B.getChatSubRoleMembers(chat);
    const list = (chat?.members || []).filter((m) => m && m.role && m.role !== "moderator");
    return typeof B?.sortMembersForDisplay === "function" ? B.sortMembersForDisplay(list) : list;
  }

  function getRoleDrawerItems(chat, roleFilter = "") {
    if (typeof B?.getRoleDrawerTimelineItems === "function") {
      return B.getRoleDrawerTimelineItems(chat, roleFilter);
    }
    const targetId = String(roleFilter || "").trim();
    const list = Array.isArray(chat?.timeline) ? chat.timeline : [];
    return list.filter((ev) => {
      if (!ev || ev.kind !== "member") return false;
      const role = String(ev.sender?.role || "").trim();
      if (!role || role === "moderator") return false;
      return !targetId || String(ev.sender?.memberId || "") === targetId;
    });
  }

  function getMemberRoleUnreadSet(chat) {
    if (!chat || typeof B?.getUnreadSubRoleIds !== "function") return new Set();
    return new Set(B.getUnreadSubRoleIds(chat) || []);
  }

  function clearVisibleRoleUnread(chat, cs) {
    if (!chat?.id || !cs || (cs.membersView || "messages") !== "messages") return false;
    if (!isViewingRoleMessages(chat.id)) return false;
    const cleared = Boolean(B?.clearRoleUnread?.(chat.id, cs.membersRoleFilter || ""));
    if (cleared) B?.syncAllTopbarMembersPillsForChat?.(chat.id);
    return cleared;
  }

  function resolveRoleQuickTarget(chat, cs) {
    const subMembers = getSubRoleMembers(chat);
    if (!subMembers.length) return null;
    if (cs.membersRoleFilter) {
      const exact = subMembers.find((m) => m.id === cs.membersRoleFilter);
      if (exact) return exact;
    }
    if (cs.membersQuickTargetId) {
      const picked = subMembers.find((m) => m.id === cs.membersQuickTargetId);
      if (picked) return picked;
    }
    // Prefer currently busy sub-role, then most recently active sub-role from timeline, then first
    const busySorted = subMembers
      .filter((m) => m.runtime?.busy || m.runtime?.inTurn)
      .sort((a, b) => Number(b.runtime?.startedAt || 0) - Number(a.runtime?.startedAt || 0));
    if (busySorted.length > 0) return busySorted[0];
    const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
    for (let i = timeline.length - 1; i >= 0; i--) {
      const ev = timeline[i];
      if (ev?.kind === "member" && ev.sender?.memberId) {
        const matched = subMembers.find((m) => m.id === ev.sender.memberId);
        if (matched) return matched;
      }
    }
    return subMembers[0];
  }

  function getRoleDraftKey(cs, targetMember) {
    if (cs.membersRoleFilter) return `member:${cs.membersRoleFilter}`;
    return targetMember?.id ? `member:${targetMember.id}` : "__all__";
  }

  function computeRoleItemMutSig(item) {
    return item
      ? `${item.actions?.length || 0}:${Array.isArray(item.nextSteps) ? item.nextSteps.length : 0}:${String(item.text || "").length}:${Array.isArray(item.workLog) ? item.workLog.length : 0}:${item.level || ""}:${item.subtitle || ""}:${item.meta?.askUserQuestionResponse?.questionPromptId || ""}`
      : "";
  }

  function getSubRoleDotClass(m) {
    const rt = m?.runtime || {};
    const isBusy = Boolean(rt.busy || rt.inTurn);
    if (isBusy) return "is-running";
    const ver = B?.normalizeMemberVerification ? B.normalizeMemberVerification(m) : m?.runtime?.verification || null;
    const isInterrupted = m?.status === "interrupted";
    const qCount = Number(rt.pendingCount || 0);
    if (isInterrupted || m?.status === "paused" || qCount > 0 || ver?.status === "retrying") return "amber";
    if (m?.status === "error" || m?.status === "failed" || ver?.status === "failed") return "red";
    return "idle";
  }

  function computeRoleChipsSig(chat, cs) {
    const subMembers = getSubRoleMembers(chat);
    const unreadSet = getMemberRoleUnreadSet(chat);
    const counts = new Map();
    const allItems = getRoleDrawerItems(chat, "");
    for (const ev of allItems) {
      if (ev.kind === "member" && ev.sender?.memberId) {
        counts.set(ev.sender.memberId, (counts.get(ev.sender.memberId) || 0) + 1);
      }
    }
    const allMsgCount = allItems.filter((ev) => ev.kind === "member" || ev.kind === "owner").length;
    return [
      cs.membersRoleFilter || "",
      allMsgCount,
      ...subMembers.map((m) => `${m.id}:${m.label}:${getSubRoleDotClass(m)}:${counts.get(m.id) || 0}:${unreadSet.has(m.id) ? 1 : 0}`),
    ].join("|");
  }

  function renderRoleChipsHtml(chat, cs) {
    const esc = B.esc;
    const subMembers = getSubRoleMembers(chat);
    const unreadSet = getMemberRoleUnreadSet(chat);
    const allItems = getRoleDrawerItems(chat, "");
    const memberCounts = new Map();
    let totalCount = 0;
    for (const ev of allItems) {
      if (ev.kind === "owner") totalCount++;
      else if (ev.kind === "member" && ev.sender?.memberId) {
        totalCount++;
        memberCounts.set(ev.sender.memberId, (memberCounts.get(ev.sender.memberId) || 0) + 1);
      }
    }
    const anySubBusy = subMembers.some((m) => Boolean(m.runtime?.busy || m.runtime?.inTurn));
    const activeFilter = cs.membersRoleFilter || "";
    const anyOtherUnread = activeFilter ? [...unreadSet].some((id) => id !== activeFilter && subMembers.some((m) => m.id === id)) : false;

    const allChip = `
      <button type="button" class="wb-role-chip${!activeFilter ? " active" : ""}" data-wb-select-role="" title="聚合查看全部子角色消息、定向发言与调度动态">
        ${anySubBusy ? '<span class="status-dot is-running"></span>' : ""}
        <span>全部角色</span>
        ${totalCount > 0 ? `<span class="wb-role-chip-count">${totalCount}</span>` : ""}
        ${anyOtherUnread ? '<span class="wb-role-unread-dot" aria-label="其他角色有新消息"></span>' : ""}
      </button>`;

    const roleChips = subMembers
      .map((m) => {
        const dotCls = getSubRoleDotClass(m);
        const count = memberCounts.get(m.id) || 0;
        const isUnread = unreadSet.has(m.id) && activeFilter !== m.id;
        const tip = typeof B?.getMemberTooltip === "function" ? B.getMemberTooltip(m) : m.label;
        return `
        <button type="button" class="wb-role-chip${activeFilter === m.id ? " active" : ""}${m.dynamic ? " is-dynamic" : ""}" data-wb-select-role="${esc(m.id)}" title="${esc(tip)}">
          <span class="status-dot ${dotCls}"></span>
          <span>${esc(m.label)}</span>
          ${count > 0 ? `<span class="wb-role-chip-count">${count}</span>` : ""}
          ${isUnread ? '<span class="wb-role-unread-dot" aria-label="有新消息"></span>' : ""}
        </button>`;
      })
      .join("");

    return allChip + roleChips;
  }

  function computeRoleInfoSig(chat, member) {
    if (!member) return "";
    const rt = member.runtime || {};
    const mr = member.mr || {};
    const peerMr = member.peerMr || {};
    return [
      member.id,
      member.label,
      member.role,
      member.status || "",
      member.specialty || "",
      member.currentTask || "",
      member.effectiveCwd || "",
      rt.busy ? 1 : 0,
      rt.inTurn ? 1 : 0,
      rt.pendingCount || 0,
      rt.lastActivity || "",
      mr.mrId || "",
      mr.autoMerge ? 1 : 0,
      mr.currentReviewer?.name || "",
      mr.checkpointsSummary?.allPass ? 1 : 0,
      peerMr.mrUrl || "",
    ].join("|");
  }

  function renderRoleInfoStripHtml(chat, member) {
    if (!member) return "";
    const esc = B.esc;
    const rt = member.runtime || {};
    const busy = Boolean(rt.busy || rt.inTurn);
    const dotCls = getSubRoleDotClass(member);
    const isMrGateway = member.role === "mr_review" && member.engine === "mr_gateway" && Boolean(member.mr);
    const actRaw = rt.lastActivity || "";
    const actText = busy
      ? (typeof B?.normalizeLiveActivityText === "function" ? B.normalizeLiveActivityText(actRaw) : actRaw) || "运行中..."
      : "";
    const metaParts = [];
    if (isMrGateway) {
      const mr = member.mr;
      metaParts.push(`${mr.repoName || "MR"} !${mr.mrId}`);
      if (mr.currentReviewer?.name) metaParts.push(`评审: ${mr.currentReviewer.name}`);
      if (mr.checkpointsSummary) metaParts.push(mr.checkpointsSummary.allPass ? "卡点全过" : "待通过卡点");
    } else {
      if (member.specialty) metaParts.push(member.specialty);
      if (member.currentTask) metaParts.push(member.currentTask);
      const shortCwd = B.shortDirLabel ? B.shortDirLabel(member.effectiveCwd || "") : "";
      if (shortCwd) metaParts.push(shortCwd);
    }
    const metaLine = metaParts.join(" · ");
    const avHtml = typeof B?.renderRoleAvatar === "function"
      ? B.renderRoleAvatar(member.role, {
          size: "xs",
          label: member.label,
          busy,
          instanceBadge: typeof B?.getMemberInstanceBadge === "function" ? B.getMemberInstanceBadge(member, chat.members || []) : "",
        })
      : "";

    let actionsHtml = "";
    if (isMrGateway) {
      const mr = member.mr;
      actionsHtml = `
        ${mr.mrUrl ? `<button type="button" class="wb-btn" data-open-mr-browser="${esc(mr.mrUrl)}">打开 MR</button>` : ""}
        <button type="button" class="wb-btn" data-mr-act="nudge" data-mr-mid="${esc(member.id)}">复查卡点</button>
        ${!["merged", "closed"].includes(member.status) ? `<button type="button" class="wb-btn primary" data-mr-act="merge" data-mr-mid="${esc(member.id)}">合并</button>` : ""}
        <button type="button" class="wb-btn" data-wb-role-open-settings="${esc(member.id)}">设置</button>`;
    } else {
      actionsHtml = `
        ${member.role === "mr_review" && member.peerMr?.mrUrl ? `<button type="button" class="wb-btn" data-open-mr-browser="${esc(member.peerMr.mrUrl)}">打开 MR</button>` : ""}
        ${busy ? `<button type="button" class="wb-btn danger" data-abort-member="${esc(member.id)}" data-clear-queue="1">打断</button>` : `<button type="button" class="wb-btn" data-reset-member="${esc(member.id)}">重置</button>`}
        <button type="button" class="wb-btn" data-wb-role-open-settings="${esc(member.id)}">设置</button>`;
    }

    return `
      <div class="wb-role-info-top">
        <div class="wb-role-info-who">
          ${avHtml}
          <strong class="wb-role-info-name truncate">${esc(member.label)}</strong>
          ${dotCls !== "idle" ? `<span class="status-dot ${dotCls}"></span>` : ""}
          ${busy && actText ? `<span class="wb-role-info-act truncate" title="${esc(actText)}">${esc(actText)}</span>` : ""}
        </div>
        <div class="wb-role-info-actions">${actionsHtml}</div>
      </div>
      ${metaLine ? `<div class="wb-role-info-meta truncate" title="${esc(metaLine)}">${esc(metaLine)}</div>` : ""}`;
  }

  function renderRoleEmptyHtml(chat, cs, subMembers) {
    const esc = B.esc;
    if (!subMembers.length) {
      return `
        <div class="wb-role-empty" data-wb-role-empty="1">
          <div class="wb-role-empty-title">当前对话暂无子角色</div>
          <button type="button" class="wb-btn primary" data-open-invite-role>${WB_SVG.plus}<span>拉入角色</span></button>
        </div>`;
    }
    if (cs.membersRoleFilter) {
      const m = subMembers.find((x) => x.id === cs.membersRoleFilter);
      return `
        <div class="wb-role-empty" data-wb-role-empty="1">
          <div class="wb-role-empty-title">${esc(m?.label || "该角色")}暂无消息</div>
        </div>`;
    }
    return `
      <div class="wb-role-empty" data-wb-role-empty="1">
        <div class="wb-role-empty-title">暂无子角色消息</div>
      </div>`;
  }

  function renderRoleTimelineHtml(chat, items, roleFilter) {
    const members = chat.members || [];
    const memberById = new Map(members.map((m) => [m.id, m]));
    if (typeof B?.renderCollabTimelineItemsHtml === "function") {
      let lastOwnerMsgId = "";
      let lastMemberMsgId = "";
      for (let i = items.length - 1; i >= 0; i--) {
        if (!lastOwnerMsgId && items[i]?.kind === "owner") lastOwnerMsgId = items[i].id;
        if (!lastMemberMsgId && items[i]?.kind === "member") lastMemberMsgId = items[i].id;
        if (lastOwnerMsgId && lastMemberMsgId) break;
      }
      return B.renderCollabTimelineItemsHtml({
        chat,
        items,
        members,
        memberById,
        activeBusyMembers: [],
        streamMode: "full",
        activeFilter: "",
        inRoleDrawer: true,
        flatMainStream: Boolean(roleFilter),
        msgIdPrefix: "wb-role-msg-",
        lastOwnerMsgId,
        lastMemberMsgId,
        lastModeratorMsgId: "",
      });
    }
    const esc = B.esc;
    return {
      html: items
        .map(
          (ev) =>
            `<article class="gc-row" id="wb-role-msg-${esc(ev.id)}" data-msg-id="${esc(ev.id)}" data-sender-member-id="${esc(ev.sender?.memberId || "")}">${esc(ev.text || "")}</article>`,
        )
        .join(""),
      lastTs: items.length ? Number(items[items.length - 1]?.ts || 0) : 0,
      lastSenderId: items.length ? items[items.length - 1]?.sender?.memberId || "" : "",
      lastKind: items.length ? items[items.length - 1]?.kind || "" : "",
    };
  }

  function hydrateRoleDrawerNode(node, chat, colWidth = 0) {
    if (!node || !chat) return;
    if (typeof B?.hydrateCollabTimelineNode === "function") {
      B.hydrateCollabTimelineNode(node, chat, colWidth);
      return;
    }
    B?.bindWorkLogInteractions?.(node);
    B?.bindImagePreviewClicks?.(node);
    B?.bindChatRefClicks?.(node);
    B?.bindWorkbenchChatLinks?.(node, chat.id);
    B?.hydrateCollapsibleProse?.(node, chat.id, { colWidth });
    B?.hydrateSystemPills?.(node, chat.id);
    B?.hydrateMermaidInContainer?.(node);
  }

  function bindRoleInfoStripButtons(stripEl, chat, cs, stageEl) {
    if (!stripEl || !chat) return;
    B?.bindCollabMemberDrawer?.(stripEl, chat);
    stripEl.querySelectorAll("[data-wb-role-open-settings]").forEach((btn) => {
      if (btn.dataset.boundRoleSet) return;
      btn.dataset.boundRoleSet = "1";
      btn.addEventListener("click", () => {
        const mid = btn.getAttribute("data-wb-role-open-settings") || "";
        cs.membersView = "manage";
        if (mid) B?.state?.chatEditingMember?.set(chat.id, mid);
        renderMembersBody(chat, cs, stageEl);
        if (mid) {
          requestAnimationFrame(() => {
            const escMid = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(mid) : mid;
            const card = stageEl.querySelector(`[data-member-card="${escMid}"]`);
            card?.scrollIntoView?.({ block: "nearest" });
          });
        }
      });
    });
  }

  function bindRoleChipsBar(chipsEl, chat, cs, stageEl) {
    if (!chipsEl || !chat) return;
    chipsEl.querySelectorAll("[data-wb-select-role]").forEach((btn) => {
      if (btn.dataset.boundRoleChip) return;
      btn.dataset.boundRoleChip = "1";
      btn.addEventListener("click", () => {
        const nextRole = btn.getAttribute("data-wb-select-role") || "";
        const inputEl = stageEl.querySelector("[data-wb-role-input]");
        if (inputEl) {
          const prevTarget = resolveRoleQuickTarget(getChatById(chat.id) || chat, cs);
          cs.roleMsgDrafts.set(getRoleDraftKey(cs, prevTarget), inputEl.value);
        }
        cs.membersRoleFilter = nextRole;
        if (nextRole) cs.membersQuickTargetId = nextRole;
        cs.roleMsgWasAtBottom = true;
        const latestChat = getChatById(chat.id) || chat;
        clearVisibleRoleUnread(latestChat, cs);
        patchRoleMessagesView(latestChat, cs, stageEl, { forceScrollBottom: true, restoreDraft: true });
      });
    });
  }

  function syncRoleQueueTray(chat, cs, stageEl, selectedMember = null) {
    const trayTarget = selectedMember || resolveRoleQuickTarget(chat, cs);
    window.WorkbenchQueuedMessagesTray?.syncRoleTray?.(stageEl, chat, {
      targetMember: trayTarget,
      api: B.api,
      showToast: B.showToast,
      onChatUpdated: (u) => { if (u?.id) B?.upsertChatInState?.(u); },
      onEditText: (restoredText) => {
        const inputEl = stageEl.querySelector("[data-wb-role-input]");
        if (!inputEl) return;
        const cur = String(inputEl.value || "").trim();
        const nextVal = cur ? `${restoredText}\n${cur}` : restoredText;
        inputEl.value = nextVal;
        const curTarget = resolveRoleQuickTarget(getChatById(chat.id) || chat, cs);
        cs.roleMsgDrafts.set(getRoleDraftKey(cs, curTarget), nextVal);
        autoResizeRoleInput(inputEl);
        syncRoleComposerUi(getChatById(chat.id) || chat, cs, stageEl);
        inputEl.focus?.();
        try { inputEl.setSelectionRange?.(nextVal.length, nextVal.length); } catch {}
      },
    });
  }

  function syncRoleComposerUi(chat, cs, stageEl, { restoreDraft = false } = {}) {
    const subMembers = getSubRoleMembers(chat);
    const activeFilter = cs.membersRoleFilter || "";
    const targetWrap = stageEl.querySelector("[data-wb-role-composer-target]");
    const selectEl = stageEl.querySelector("[data-wb-role-target-select]");
    const inputEl = stageEl.querySelector("[data-wb-role-input]");
    const sendBtn = stageEl.querySelector("[data-wb-role-send]");
    const targetMember = resolveRoleQuickTarget(chat, cs);
    if (targetMember && !activeFilter && cs.membersQuickTargetId !== targetMember.id) {
      cs.membersQuickTargetId = targetMember.id;
    }

    const showTargetSelect = !activeFilter && subMembers.length > 0;
    if (targetWrap) targetWrap.classList.toggle("hidden", !showTargetSelect);
    if (selectEl) {
      const nextSig = `${activeFilter}|${targetMember?.id || ""}|${subMembers.map((m) => `${m.id}:${m.label}`).join(",")}`;
      if (selectEl.dataset.targetSig !== nextSig) {
        selectEl.dataset.targetSig = nextSig;
        const esc = B.esc;
        selectEl.innerHTML = subMembers
          .map(
            (m) =>
              `<option value="${esc(m.id)}"${targetMember?.id === m.id ? " selected" : ""}>${esc(m.label)}</option>`,
          )
          .join("");
      }
      selectEl.disabled = !subMembers.length;
    }
    if (inputEl) {
      inputEl.disabled = !subMembers.length;
      const rawTargetLabel = String(targetMember?.label || "").trim();
      const shortTargetLabel =
        rawTargetLabel.length > 10 ? `${rawTargetLabel.slice(0, 10)}…` : rawTargetLabel;
      const nextPlaceholder = !subMembers.length
        ? "暂无可发送的子角色"
        : shortTargetLabel
          ? `发给 @${shortTargetLabel}...`
          : "发消息给角色...";
      if (inputEl.getAttribute("placeholder") !== nextPlaceholder) {
        inputEl.setAttribute("placeholder", nextPlaceholder);
      }
      const nextTitle = targetMember
        ? `发给 @${targetMember.label}（Enter 发送，Shift+Enter 换行）`
        : "";
      if (inputEl.getAttribute("title") !== nextTitle) {
        if (nextTitle) inputEl.setAttribute("title", nextTitle);
        else inputEl.removeAttribute("title");
      }
      if (restoreDraft) {
        const saved = cs.roleMsgDrafts.get(getRoleDraftKey(cs, targetMember)) || "";
        if (inputEl.value !== saved) {
          inputEl.value = saved;
          autoResizeRoleInput(inputEl);
        }
      }
    }
    if (sendBtn) {
      const hasVal = Boolean(inputEl && inputEl.value.trim());
      sendBtn.disabled = !subMembers.length || !targetMember || Boolean(cs.roleMsgSending) || !hasVal;
    }
    const delivSlot = stageEl.querySelector("[data-cp-deliv-slot]");
    if (delivSlot) {
      const pro = window.WorkbenchComposerPro;
      const isBusy = Boolean(targetMember && targetMember.engine !== "mr_gateway" && (targetMember.runtime?.busy || targetMember.runtime?.inTurn));
      const curMode = pro?.getDeliveryMode?.() || "queue";
      const delivSig = isBusy ? `1:${curMode}` : "0";
      if (!delivSlot.dataset || delivSlot.dataset.delivSig !== delivSig) {
        if (delivSlot.dataset) delivSlot.dataset.delivSig = delivSig;
        const pillHtml = isBusy ? (pro?.renderBusyDeliveryPillHtml?.({ busy: true, deliveryMode: curMode }) || "") : "";
        delivSlot.classList.toggle("hidden", !pillHtml);
        delivSlot.innerHTML = pillHtml;
      }
      pro?.bindQuickBar?.(delivSlot, {
        onDeliveryModeChange: (next) => {
          window.WorkbenchQueuedMessagesTray?.syncDeliverySlots?.(next);
          syncRoleComposerUi(getChatById(chat.id) || chat, cs, stageEl);
        },
      });
    }
  }

  function autoResizeRoleInput(el) {
    if (!el || !el.style) return;
    el.style.height = "auto";
    const maxH = 120;
    const h = Number(el.scrollHeight || 0);
    if (h > 0) el.style.height = `${Math.min(maxH, Math.max(32, h))}px`;
  }

  async function sendRoleDrawerMessage(chatId, cs, stageEl) {
    const chat = getChatById(chatId);
    if (!chat || cs.roleMsgSending) return;
    const inputEl = stageEl.querySelector("[data-wb-role-input]");
    if (!inputEl) return;
    const rawText = inputEl.value.trim();
    if (!rawText) return;
    const targetMember = resolveRoleQuickTarget(chat, cs);
    if (!targetMember) {
      B?.showToast?.("当前群暂无可发送的子角色", true);
      return;
    }
    const label = String(targetMember.label || "").trim();
    const escLbl = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hasMention = label && new RegExp(`@${escLbl}(?=$|[\\s,，。：:、!?！？;)）\\]])`, "i").test(rawText);
    const finalText = hasMention || !label ? rawText : `@${label} ${rawText}`;
    const mentions = [{ memberId: targetMember.id, role: targetMember.role, label }];
    const draftKey = getRoleDraftKey(cs, targetMember);

    const dispatchNow = async ({ interrupt = false, clearQueue = false, delivery = "" } = {}) => {
      cs.roleMsgSending = true;
      const sendBtn = stageEl.querySelector("[data-wb-role-send]");
      if (sendBtn) sendBtn.disabled = true;
      const prevDraft = inputEl.value;
      inputEl.value = "";
      cs.roleMsgDrafts.set(draftKey, "");
      autoResizeRoleInput(inputEl);
      try {
        const mode = typeof B?.getTargetComposerSettings === "function"
          ? B.getTargetComposerSettings(targetMember).mode
          : targetMember.mode || "auto";
        const resolvedDelivery = delivery === "steer" || delivery === "queue" ? delivery : "queue";
        const res = await B.api(`/api/chats/${encodeURIComponent(chat.id)}/messages`, {
          method: "POST",
          body: JSON.stringify({
            text: finalText,
            interrupt: Boolean(interrupt) || resolvedDelivery === "steer",
            clearQueue: Boolean(clearQueue),
            delivery: resolvedDelivery,
            mentions,
            mode,
            async: true,
          }),
        });
        if (res?.chat) B?.upsertChatInState?.(res.chat);
        cs.roleMsgWasAtBottom = true;
        const latest = getChatById(chat.id) || chat;
        if (isVisibleWorkbenchForChat(chat.id) && stageEl.querySelector("[data-wb-role-msg-view]")) {
          patchRoleMessagesView(latest, cs, stageEl, { forceScrollBottom: true });
        }
      } catch (err) {
        inputEl.value = prevDraft;
        cs.roleMsgDrafts.set(draftKey, prevDraft);
        autoResizeRoleInput(inputEl);
        B?.showToast?.(`发送失败: ${err.message}`, true);
      } finally {
        cs.roleMsgSending = false;
        syncRoleComposerUi(getChatById(chat.id) || chat, cs, stageEl);
        inputEl.focus?.();
      }
    };

    const isTargetBusyOrQueued =
      targetMember.engine !== "mr_gateway" &&
      Boolean(targetMember.runtime?.busy || targetMember.runtime?.inTurn || (targetMember.runtime?.pendingCount || 0) > 0);
    const deliveryMode = isTargetBusyOrQueued ? (window.WorkbenchComposerPro?.getDeliveryMode?.() || "queue") : "queue";
    await dispatchNow({
      interrupt: isTargetBusyOrQueued && deliveryMode === "steer",
      clearQueue: false,
      delivery: deliveryMode,
    });
  }

  function patchRoleMessagesView(chat, cs, stageEl, { forceScrollBottom = false, restoreDraft = false } = {}) {
    if (!chat || !cs || !stageEl) return;
    const viewEl = stageEl.querySelector("[data-wb-role-msg-view]");
    if (!viewEl) return;

    clearVisibleRoleUnread(chat, cs);
    const subMembers = getSubRoleMembers(chat);
    // If selected sub-role was removed, gracefully fall back to 全部角色
    if (cs.membersRoleFilter && !subMembers.some((m) => m.id === cs.membersRoleFilter)) {
      cs.membersRoleFilter = "";
    }
    const roleFilter = cs.membersRoleFilter || "";
    const selectedMember = roleFilter ? subMembers.find((m) => m.id === roleFilter) || null : null;
    const isSingleMode = Boolean(selectedMember && window.WorkbenchRoleChatView);
    const curMode = viewEl.getAttribute("data-wb-role-mode") === "single"
      ? `single:${viewEl.getAttribute("data-wb-role-member-id") || ""}`
      : "all";
    const desiredMode = isSingleMode ? `single:${selectedMember.id}` : "all";
    if (curMode !== desiredMode) {
      renderMembersBody(chat, cs, stageEl);
      return;
    }

    // 1. Update dual-view toggle metadata
    const manageCountEl = stageEl.querySelector("[data-wb-manage-count]");
    if (manageCountEl) manageCountEl.textContent = String((chat.members || []).length);
    const msgUnreadDot = stageEl.querySelector("[data-wb-msg-tab-unread]");
    if (msgUnreadDot) msgUnreadDot.classList.add("hidden");

    // 2. Role chips bar (hide when no sub-roles exist; preserve horizontal scroll position)
    const chipsEl = stageEl.querySelector("[data-wb-role-chips-bar]");
    if (chipsEl) {
      const hideChips = subMembers.length === 0;
      chipsEl.classList.toggle("hidden", hideChips);
      if (hideChips) {
        if (chipsEl.dataset.chipsSig) {
          chipsEl.dataset.chipsSig = "";
          chipsEl.innerHTML = "";
        }
      } else {
        const nextChipsSig = computeRoleChipsSig(chat, cs);
        if (chipsEl.dataset.chipsSig !== nextChipsSig) {
          const prevLeft = chipsEl.scrollLeft || 0;
          chipsEl.dataset.chipsSig = nextChipsSig;
          chipsEl.innerHTML = renderRoleChipsHtml(chat, cs);
          chipsEl.scrollLeft = prevLeft;
          bindRoleChipsBar(chipsEl, chat, cs, stageEl);
        }
      }
    }

    // 3. Single-role compact info strip
    const infoEl = stageEl.querySelector("[data-wb-role-info-strip]");
    if (infoEl) {
      if (!selectedMember) {
        infoEl.classList.add("hidden");
        if (infoEl.dataset.infoSig) {
          infoEl.dataset.infoSig = "";
          infoEl.innerHTML = "";
        }
      } else {
        infoEl.classList.remove("hidden");
        const nextInfoSig = computeRoleInfoSig(chat, selectedMember);
        if (infoEl.dataset.infoSig !== nextInfoSig) {
          infoEl.dataset.infoSig = nextInfoSig;
          infoEl.innerHTML = renderRoleInfoStripHtml(chat, selectedMember);
          bindRoleInfoStripButtons(infoEl, chat, cs, stageEl);
        }
      }
    }

    const scroller = stageEl.querySelector("[data-wb-role-msg-scroll]");
    const listEl = stageEl.querySelector("[data-wb-role-msg-list]");
    const liveEl = stageEl.querySelector("[data-wb-role-live-area]");
    const wasAtBottom = scroller
      ? forceScrollBottom || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80
      : true;
    const prevScrollTop = scroller ? scroller.scrollTop : 0;
    const colWidth = Math.round(listEl?.getBoundingClientRect?.().width || scroller?.clientWidth || 0);

    // 4. Role message list (tail-append fast path preserves existing DOM & collapsed/expanded states)
    const items = getRoleDrawerItems(chat, roleFilter);
    const busySubs = subMembers
      .filter((m) => Boolean(m.runtime?.busy) && (!roleFilter || m.id === roleFilter))
      .sort((a, b) => Number(a.runtime?.startedAt || Number.MAX_SAFE_INTEGER) - Number(b.runtime?.startedAt || Number.MAX_SAFE_INTEGER));

    const prevMeta = cs.roleMsgMeta;
    if (listEl) {
      if (!items.length && !busySubs.length) {
        const emptyKey = `empty:${roleFilter}:${subMembers.length > 0 ? 1 : 0}`;
        if (!prevMeta || prevMeta.emptyKey !== emptyKey || !listEl.querySelector("[data-wb-role-empty]")) {
          listEl.innerHTML = renderRoleEmptyHtml(chat, cs, subMembers);
          B?.bindCollabMemberDrawer?.(listEl, chat);
          cs.roleMsgMeta = {
            chatId: chat.id,
            roleFilter,
            emptyKey,
            timelineIds: [],
            listSig: "",
            lastTs: 0,
            lastSenderId: "",
            lastKind: "",
            lastItemSig: "",
            liveSigs: prevMeta?.liveSigs instanceof Map ? prevMeta.liveSigs : new Map(),
          };
        }
      } else {
        const nextListSig = items.map((ev) => `${ev.id}:${computeRoleItemMutSig(ev)}`).join(",");
        const sameFilter = prevMeta && prevMeta.chatId === chat.id && prevMeta.roleFilter === roleFilter && !prevMeta.emptyKey;
        const canTailAppend =
          sameFilter &&
          prevMeta.timelineIds.length > 0 &&
          items.length >= prevMeta.timelineIds.length &&
          !listEl.querySelector("[data-wb-role-empty]") &&
          (() => {
            for (let i = 0; i < prevMeta.timelineIds.length; i++) {
              if (items[i]?.id !== prevMeta.timelineIds[i]) return false;
            }
            const prevLast = items[prevMeta.timelineIds.length - 1];
            return prevLast && prevLast.kind !== "system" && computeRoleItemMutSig(prevLast) === prevMeta.lastItemSig;
          })();

        if (canTailAppend) {
          const newItems = items.slice(prevMeta.timelineIds.length);
          if (newItems.length > 0 && typeof B?.renderCollabTimelineItemsHtml === "function") {
            const members = chat.members || [];
            const memberById = new Map(members.map((m) => [m.id, m]));
            let lastOwnerMsgId = "";
            let lastMemberMsgId = "";
            for (let i = items.length - 1; i >= 0; i--) {
              if (!lastOwnerMsgId && items[i]?.kind === "owner") lastOwnerMsgId = items[i].id;
              if (!lastMemberMsgId && items[i]?.kind === "member") lastMemberMsgId = items[i].id;
              if (lastOwnerMsgId && lastMemberMsgId) break;
            }
            const sliceRes = B.renderCollabTimelineItemsHtml({
              chat,
              items: newItems,
              members,
              memberById,
              activeBusyMembers: [],
              streamMode: "full",
              activeFilter: "",
              inRoleDrawer: true,
              flatMainStream: isSingleMode,
              msgIdPrefix: "wb-role-msg-",
              lastOwnerMsgId,
              lastMemberMsgId,
              lastModeratorMsgId: "",
              initPrevTs: prevMeta.lastTs || 0,
              initPrevSenderId: prevMeta.lastSenderId || "",
              initPrevKind: prevMeta.lastKind || "",
            });
            const temp = document.createElement("div");
            temp.innerHTML = sliceRes.html;
            const addedNodes = [...temp.children];
            const frag = document.createDocumentFragment();
            for (const node of addedNodes) frag.appendChild(node);
            listEl.appendChild(frag);
            for (const node of addedNodes) hydrateRoleDrawerNode(node, chat, colWidth);
            prevMeta.timelineIds = items.map((ev) => ev.id);
            prevMeta.listSig = nextListSig;
            prevMeta.lastTs = sliceRes.lastTs;
            prevMeta.lastSenderId = sliceRes.lastSenderId;
            prevMeta.lastKind = sliceRes.lastKind;
            prevMeta.lastItemSig = computeRoleItemMutSig(items[items.length - 1]);
          }
        } else if (!sameFilter || prevMeta.listSig !== nextListSig || listEl.querySelector("[data-wb-role-empty]")) {
          const rendered = renderRoleTimelineHtml(chat, items, roleFilter);
          listEl.innerHTML = rendered.html;
          hydrateRoleDrawerNode(listEl, chat, colWidth);
          cs.roleMsgMeta = {
            chatId: chat.id,
            roleFilter,
            emptyKey: "",
            timelineIds: items.map((ev) => ev.id),
            listSig: nextListSig,
            lastTs: rendered.lastTs,
            lastSenderId: rendered.lastSenderId,
            lastKind: rendered.lastKind,
            lastItemSig: computeRoleItemMutSig(items[items.length - 1]),
            liveSigs: prevMeta?.liveSigs instanceof Map ? prevMeta.liveSigs : new Map(),
          };
        }
      }
    }

    // 5. Sub-role live streaming bubbles (isolated from main chat [data-live-member-slot])
    if (liveEl) {
      const liveSigs = cs.roleMsgMeta?.liveSigs instanceof Map ? cs.roleMsgMeta.liveSigs : new Map();
      const activeIds = new Set(busySubs.map((m) => m.id));
      liveEl.querySelectorAll("[data-wb-role-live-slot]").forEach((slotNode) => {
        const mid = slotNode.getAttribute("data-wb-role-live-slot") || "";
        if (!activeIds.has(mid)) {
          liveSigs.delete(mid);
          slotNode.remove();
        }
      });
      const isParallel = !isSingleMode && busySubs.length >= 2;
      for (const m of busySubs) {
        const rt = m.runtime || {};
        const wl = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
        const liveGroupId = `live:chat:${chat.id}:${m.id}`;
        const isGroupOpen = B?.state?.workGroupState?.get?.(liveGroupId) ? 1 : 0;
        const stepsOpen = !B?.state?.liveStepsCollapsed?.has?.(`${chat.id}:${m.id}`) ? 1 : 0;
        const diffSig = rt.diffStats ? `${rt.diffStats.added || 0}/${rt.diffStats.removed || 0}` : "";
        const progSig = typeof B?.computeMemberProgressSig === "function" ? B.computeMemberProgressSig(m) : "";
        const wlSig = typeof B?.computeLiveWorkLogSig === "function" ? B.computeLiveWorkLogSig(wl, rt.lastActivity) : `${wl.length}:${rt.lastActivity || ""}`;
        const pendingSig = typeof B?.computePendingJobsSig === "function" ? B.computePendingJobsSig(rt) : String(rt.pendingCount || 0);
        const memberSig = isSingleMode && window.WorkbenchRoleChatView?.computeLiveSig
          ? window.WorkbenchRoleChatView.computeLiveSig(chat, m, B)
          : `${isParallel ? 1 : 0}|${m.label}|${m.currentTask || ""}|${rt.startedAt || 0}|${pendingSig}|${rt.lastActivity || ""}|${diffSig}|${isGroupOpen}|${stepsOpen}|${progSig}|${wlSig}`;

        const escMid = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(m.id) : m.id.replace(/["\\]/g, "\\$&");
        let slotNode = liveEl.querySelector(`[data-wb-role-live-slot="${escMid}"]`);
        if (!slotNode) {
          slotNode = document.createElement("div");
          slotNode.className = "wb-role-live-slot";
          slotNode.setAttribute("data-wb-role-live-slot", m.id);
          liveEl.appendChild(slotNode);
        }
        if (liveSigs.get(m.id) !== memberSig || !slotNode.innerHTML) {
          liveSigs.set(m.id, memberSig);
          const existingFlat = isSingleMode && typeof slotNode.querySelector === "function"
            ? slotNode.querySelector(`#wb-role-live-${escMid}.gc-row-live-flat`)
            : null;
          if (existingFlat && typeof B?.patchFlatLiveMemberElement === "function") {
            const patchRes = B.patchFlatLiveMemberElement(existingFlat, stageEl, chat, m, { isParallel: false });
            if (patchRes?.patched) continue;
          }
          const bubbleHtml =
            typeof B?.renderLiveMemberBubbleHtml === "function"
              ? B.renderLiveMemberBubbleHtml(chat, m, { isParallel, idPrefix: "wb-role-live-", flatMainStream: isSingleMode })
              : `<div class="gc-row gc-row-live" id="wb-role-live-${B.esc(m.id)}">${B.esc(m.label)}: ${B.esc((typeof B?.normalizeLiveActivityText === "function" ? B.normalizeLiveActivityText(rt.lastActivity || "") : rt.lastActivity) || "运行中...")}</div>`;
          slotNode.innerHTML = bubbleHtml;
          B?.bindWorkLogInteractions?.(slotNode);
          B?.bindMemberInterruptButtons?.(slotNode, chat);
          B?.bindLiveProgressInteractions?.(slotNode);
          B?.bindQueuePopoverTriggers?.(slotNode, stageEl, chat);
          B?.bindWorkbenchChatLinks?.(slotNode, chat.id);
        }
      }
      liveEl.classList.toggle("hidden", busySubs.length === 0);
      if (cs.roleMsgMeta) cs.roleMsgMeta.liveSigs = liveSigs;
    }

    // 6. Sync queued messages tray & composer metadata without touching active textarea draft or IME composition
    if (isSingleMode) {
      window.WorkbenchRoleChatView.syncComposerState(stageEl, chat, selectedMember, B);
    } else {
      syncRoleQueueTray(chat, cs, stageEl, selectedMember);
      syncRoleComposerUi(chat, cs, stageEl, { restoreDraft });
    }

    // 7. Highlight jumped message or restore/stick scroll
    if (scroller) {
      if (cs.roleMsgPendingHighlightId) {
        const targetId = cs.roleMsgPendingHighlightId;
        cs.roleMsgPendingHighlightId = "";
        const escTid = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(targetId) : targetId.replace(/["\\]/g, "\\$&");
        const targetEl = scroller.querySelector(`[data-msg-id="${escTid}"]`);
        if (targetEl) {
          targetEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
          targetEl.classList?.remove?.("gc-flash");
          void targetEl.offsetWidth;
          targetEl.classList?.add?.("gc-flash");
        } else if (wasAtBottom) {
          scroller.scrollTop = scroller.scrollHeight;
        }
      } else if (wasAtBottom) {
        scroller.scrollTop = scroller.scrollHeight;
      } else {
        scroller.scrollTop = prevScrollTop;
      }
      cs.roleMsgScrollTop = scroller.scrollTop;
      cs.roleMsgWasAtBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    }
  }

  function computeMembersSig(chat) {
    const editingId = B?.state?.chatEditingMember?.get(chat.id) || "";
    const sc = chat.scaling ? `${chat.scaling.enabled ? 1 : 0}:${chat.scaling.maxDev || 0}:${chat.scaling.maxQa || 0}:${chat.scaling.maxTotalDynamic || 0}` : "";
    const ts = chat.teamStats ? `${chat.teamStats.devCount}:${chat.teamStats.devBusy}:${chat.teamStats.qaCount}:${chat.teamStats.qaBusy}:${chat.teamStats.dynamicCount}` : "";
    return [
      editingId,
      sc,
      ts,
      ...(chat.members || []).map(
        (m) => {
          const p = m.runtime?.progress;
          const pSig = B?.computeMemberProgressSig ? B.computeMemberProgressSig(m) : `${p?.source || ""}:${p?.status || ""}:${p?.percent ?? ""}:${p?.currentStepIndex || 0}:${p?.currentDetail || ""}:${m.runtime?.verification?.status || ""}`;
          const stepsOpen = B?.state?.drawerStepsExpanded?.has(`${chat.id}:${m.id}`) ? 1 : 0;
          return `${m.id}:${m.label}:${m.specialty || ""}:${(m.ownedPaths || []).join(";")}:${m.currentTask || ""}:${m.dynamic ? 1 : 0}:${m.allocatedBy || ""}:${m.allocationReason || ""}:${m.isolateWorktree ? 1 : 0}:${m.worktreePath || ""}:${m.instanceIndex || 0}:${m.status}:${m.runtime?.busy ? 1 : 0}:${m.runtime?.pendingCount || 0}:${m.runtime?.lastActivity || ""}:${m.runtime?.activeBatchId || ""}:${m.effectiveModel || ""}:${m.effort || ""}:${m.mode || ""}:${m.effectiveCwd || ""}:${m.mr?.round || 0}:${m.mr?.autoMerge ? 1 : 0}:${m.mr?.checkpointsSummary?.checkedAt || 0}:${stepsOpen}:${pSig}`;
        },
      ),
    ].join("|");
  }

  function renderMembersBody(chat, cs, bodyEl) {
    const esc = B.esc;
    const members = chat.members || [];
    const viewMode = cs.membersView === "manage" ? "manage" : "messages";
    cs.membersView = viewMode;
    cs.lastMembersSig = computeMembersSig(chat);
    const unreadSet = getMemberRoleUnreadSet(chat);
    const showMsgUnreadDot = viewMode !== "messages" && unreadSet.size > 0;

    const subbarHtml = `
      <div class="wb-subbar wb-members-subbar">
        <div class="wb-subbar-left">
          <div class="wb-members-view-switch" role="tablist" aria-label="成员面板视图">
            <button type="button" role="tab" aria-selected="${viewMode === "messages" ? "true" : "false"}" class="wb-members-view-seg${viewMode === "messages" ? " active" : ""}" data-wb-members-view="messages">
              <span>角色消息</span>
              <span class="wb-role-unread-dot${showMsgUnreadDot ? "" : " hidden"}" data-wb-msg-tab-unread aria-label="有未读角色消息"></span>
            </button>
            <button type="button" role="tab" aria-selected="${viewMode === "manage" ? "true" : "false"}" class="wb-members-view-seg${viewMode === "manage" ? " active" : ""}" data-wb-members-view="manage">
              <span>成员管理</span>
              <span class="wb-members-seg-count" data-wb-manage-count>${members.length}</span>
            </button>
          </div>
        </div>
        <div class="wb-subbar-right">
          <button type="button" class="wb-btn primary wb-invite-role-btn" data-open-invite-role title="拉入研发、测试、MR 评审或自定义角色">${WB_SVG.plus}<span>拉角色</span></button>
        </div>
      </div>`;

    if (viewMode === "manage") {
      window.WorkbenchRoleChatView?.destroy?.(bodyEl);
      cs.roleMsgMeta = null;
      const drawerHtml =
        typeof B.renderCollabMemberDrawerHtml === "function"
          ? B.renderCollabMemberDrawerHtml(chat, { embedded: true })
          : "";
      bodyEl.innerHTML = `
        <div class="wb-members-shell" data-wb-members-shell data-view="manage">
          ${subbarHtml}
          <div class="wb-members-host" data-wb-members-host>
            ${drawerHtml}
          </div>
        </div>`;
      B.bindCollabMemberDrawer?.(bodyEl, chat);
    } else {
      clearVisibleRoleUnread(chat, cs);
      const subMembers = getSubRoleMembers(chat);
      if (cs.membersRoleFilter && !subMembers.some((m) => m.id === cs.membersRoleFilter)) {
        cs.membersRoleFilter = "";
      }
      const selectedMember = cs.membersRoleFilter ? subMembers.find((m) => m.id === cs.membersRoleFilter) || null : null;
      const useSingleView = Boolean(selectedMember && window.WorkbenchRoleChatView);
      const targetMember = resolveRoleQuickTarget(chat, cs);
      const initialDraft = cs.roleMsgDrafts.get(getRoleDraftKey(cs, targetMember)) || "";
      cs.roleMsgMeta = null;
      window.WorkbenchRoleChatView?.destroy?.(bodyEl);
      const messagesInnerHtml = useSingleView
        ? window.WorkbenchRoleChatView.buildShellHtml(chat, selectedMember, B)
        : `
          <div class="wb-role-msg-view" data-wb-role-msg-view data-wb-role-mode="all">
            <div class="wb-role-chips-bar" data-wb-role-chips-bar></div>
            <div class="wb-role-info-strip hidden" data-wb-role-info-strip></div>
            <div class="wb-role-msg-scroll" data-wb-role-msg-scroll>
              <div class="wb-role-msg-list" data-wb-role-msg-list></div>
              <div class="wb-role-live-area hidden" data-wb-role-live-area></div>
            </div>
            <div class="composer-queue-tray wb-role-queue-tray hidden" data-wb-role-queue-tray></div>
            <div class="wb-role-composer" data-wb-role-composer>
              <div class="wb-role-composer-target${!cs.membersRoleFilter && subMembers.length > 0 ? "" : " hidden"}" data-wb-role-composer-target>
                <span class="wb-role-composer-target-label">发给</span>
                <select class="wb-select wb-role-target-select" data-wb-role-target-select aria-label="选择发送目标角色"></select>
              </div>
              <div class="wb-role-composer-row">
                <textarea class="wb-role-input" data-wb-role-input rows="1" placeholder="输入消息发给角色..." ${subMembers.length ? "" : "disabled"}>${esc(initialDraft)}</textarea>
                <span class="cp-deliv-slot hidden" data-cp-deliv-slot></span>
                <button type="button" class="wb-btn primary wb-role-send-btn" data-wb-role-send disabled>发送</button>
              </div>
            </div>
          </div>`;
      bodyEl.innerHTML = `
        <div class="wb-members-shell" data-wb-members-shell data-view="messages">
          ${subbarHtml}
          ${messagesInnerHtml}
        </div>`;

      bodyEl.querySelectorAll("[data-open-invite-role]").forEach((btn) => {
        if (btn.dataset.boundMem) return;
        btn.dataset.boundMem = "1";
        btn.addEventListener("click", () => B?.openInviteRoleModal?.(chat.id));
      });

      const scroller = bodyEl.querySelector("[data-wb-role-msg-scroll]");
      scroller?.addEventListener(
        "scroll",
        () => {
          cs.roleMsgScrollTop = scroller.scrollTop;
          cs.roleMsgWasAtBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
        },
        { passive: true },
      );

      scroller?.addEventListener("click", (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target) return;
        const latestChat = getChatById(chat.id) || chat;
        const liveSelected = useSingleView && selectedMember ? (latestChat.members || []).find((m) => m && m.id === selectedMember.id) || selectedMember : null;
        if (liveSelected && window.WorkbenchRoleChatView?.handleTimelineClick?.(ev, bodyEl, latestChat, liveSelected, B)) return;

        const focusBtn = target.closest("[data-focus-member]");
        if (focusBtn) {
          const mid = focusBtn.getAttribute("data-focus-member") || "";
          if (mid && getSubRoleMembers(latestChat).some((m) => m.id === mid)) {
            cs.membersRoleFilter = mid;
            cs.membersQuickTargetId = mid;
            patchRoleMessagesView(latestChat, cs, bodyEl, { forceScrollBottom: true, restoreDraft: true });
          }
          return;
        }

        const mentionBtn = target.closest("[data-mention-id]");
        if (mentionBtn) {
          const mid = mentionBtn.getAttribute("data-mention-id") || "";
          if (mid && getSubRoleMembers(latestChat).some((m) => m.id === mid)) {
            cs.membersQuickTargetId = mid;
            if (!useSingleView) syncRoleComposerUi(latestChat, cs, bodyEl);
            (bodyEl.querySelector("[data-composer-input]") || bodyEl.querySelector("[data-wb-role-input]"))?.focus?.();
          }
          return;
        }

        const proseBtn = target.closest("[data-toggle-prose]");
        if (proseBtn) {
          const wrapEl = proseBtn.closest(".gc-prose-wrap");
          if (wrapEl) {
            const nextExpanded = wrapEl.classList.contains("is-collapsed");
            B?.setProseWrapExpanded?.(wrapEl, chat.id, nextExpanded, { persist: true });
          }
          return;
        }

        const sysGroupBtn = target.closest("[data-toggle-sys-group]");
        if (sysGroupBtn) {
          const groupEl = sysGroupBtn.closest(".gc-sys-group");
          if (groupEl) {
            const nextExpanded = !groupEl.classList.contains("is-expanded");
            B?.setSysGroupExpanded?.(groupEl, chat.id, nextExpanded, { persist: true });
          }
          return;
        }

        const sysPill = target.closest("[data-sys-pill]");
        if (sysPill && sysPill.classList.contains("is-expandable")) {
          const msgId = sysPill.getAttribute("data-sys-pill") || "";
          const nextExpanded = !sysPill.classList.contains("is-expanded");
          sysPill.classList.toggle("is-expanded", nextExpanded);
          sysPill.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
          const textEl = sysPill.querySelector(".gc-system-text");
          if (textEl && sysPill.hasAttribute("data-sys-full")) {
            textEl.textContent = nextExpanded
              ? sysPill.getAttribute("data-sys-full") || ""
              : sysPill.getAttribute("data-sys-short") || "";
          }
          if (msgId && B?.state?.chatSystemPillExpandState) {
            let map = B.state.chatSystemPillExpandState.get(chat.id);
            if (!map) {
              map = new Map();
              B.state.chatSystemPillExpandState.set(chat.id, map);
            }
            map.set(msgId, nextExpanded);
          }
          if (!nextExpanded) B?.hydrateSystemPills?.(sysPill.parentElement || bodyEl, chat.id);
          return;
        }

        const scrollMsgBtn = target.closest("[data-scroll-msg]");
        if (scrollMsgBtn) {
          const targetId = scrollMsgBtn.getAttribute("data-scroll-msg") || "";
          const escTid = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(targetId) : targetId;
          const insideEl = targetId ? scroller.querySelector(`[data-msg-id="${escTid}"]`) : null;
          const mainEl = !insideEl && targetId ? document.querySelector(`#gc-msg-${escTid}`) : null;
          const el = insideEl || mainEl;
          if (el) {
            el.scrollIntoView?.({ behavior: "smooth", block: "center" });
            el.classList?.remove?.("gc-flash");
            void el.offsetWidth;
            el.classList?.add?.("gc-flash");
          } else {
            B?.showToast?.("原消息不在当前窗口内");
          }
          return;
        }

        const retryBtn = target.closest("[data-retry-msg-id]");
        if (retryBtn && !retryBtn.disabled) {
          B?.retryCollabFailedMessage?.(chat.id, retryBtn.getAttribute("data-retry-msg-id") || "");
          return;
        }

        const forkBtn = target.closest("[data-fork-msg-id]");
        if (forkBtn) {
          B?.forkCollabChatAtMessage?.(chat.id, forkBtn.getAttribute("data-fork-msg-id") || "");
          return;
        }

        const rewindBtn = target.closest("[data-rewind-cp-id]");
        if (rewindBtn) {
          B?.openRewindModal?.(chat.id, rewindBtn.getAttribute("data-rewind-cp-id") || "");
          return;
        }

        const prefillBtn = target.closest("[data-prefill-channel]");
        if (prefillBtn) {
          B?.openSendChannelModal?.(chat.id, prefillBtn.getAttribute("data-prefill-channel") || "");
          return;
        }

        const msgMoreBtn = target.closest("[data-toggle-msg-actions]");
        if (msgMoreBtn) {
          ev.stopPropagation();
          const row = msgMoreBtn.closest(".gc-row");
          if (row) {
            const willOpen = !row.classList.contains("actions-open");
            scroller.querySelectorAll(".gc-row.actions-open").forEach((r) => {
              if (r !== row) r.classList.remove("actions-open");
            });
            row.classList.toggle("actions-open", willOpen);
            msgMoreBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
          }
        }
      });

      if (useSingleView) {
        window.WorkbenchRoleChatView.mountComposer(bodyEl, chat, selectedMember, B, {
          onAfterSend: (latest) => {
            cs.roleMsgWasAtBottom = true;
            if (isVisibleWorkbenchForChat(chat.id) && bodyEl.querySelector("[data-wb-role-msg-view]")) {
              patchRoleMessagesView(latest, cs, bodyEl, { forceScrollBottom: true });
            }
          },
        });
        patchRoleMessagesView(chat, cs, bodyEl, { forceScrollBottom: !cs.roleMsgPendingHighlightId, restoreDraft: true });
      } else {
        const selectEl = bodyEl.querySelector("[data-wb-role-target-select]");
        const inputEl = bodyEl.querySelector("[data-wb-role-input]");
        const sendBtn = bodyEl.querySelector("[data-wb-role-send]");

        selectEl?.addEventListener("change", () => {
          const latestChat = getChatById(chat.id) || chat;
          if (inputEl) {
            const prevTarget = resolveRoleQuickTarget(latestChat, cs);
            cs.roleMsgDrafts.set(getRoleDraftKey(cs, prevTarget), inputEl.value);
          }
          cs.membersQuickTargetId = selectEl.value || "";
          syncRoleQueueTray(latestChat, cs, bodyEl, null);
          syncRoleComposerUi(latestChat, cs, bodyEl, { restoreDraft: true });
        });

        inputEl?.addEventListener("input", () => {
          const latestChat = getChatById(chat.id) || chat;
          const targetMember = resolveRoleQuickTarget(latestChat, cs);
          if (!cs.membersRoleFilter && !cs.membersQuickTargetId && targetMember?.id && inputEl.value.trim()) {
            cs.membersQuickTargetId = targetMember.id;
          }
          cs.roleMsgDrafts.set(getRoleDraftKey(cs, targetMember), inputEl.value);
          autoResizeRoleInput(inputEl);
          if (sendBtn) sendBtn.disabled = !targetMember || Boolean(cs.roleMsgSending) || !inputEl.value.trim();
        });

        inputEl?.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229) {
            ev.preventDefault();
            void sendRoleDrawerMessage(chat.id, cs, bodyEl);
          }
        });

        sendBtn?.addEventListener("click", () => {
          void sendRoleDrawerMessage(chat.id, cs, bodyEl);
        });

        patchRoleMessagesView(chat, cs, bodyEl, { forceScrollBottom: !cs.roleMsgPendingHighlightId, restoreDraft: true });
        if (inputEl && inputEl.value) autoResizeRoleInput(inputEl);
      }
    }

    bodyEl.querySelectorAll("[data-wb-members-view]").forEach((btn) => {
      if (btn.dataset.boundViewSwitch) return;
      btn.dataset.boundViewSwitch = "1";
      btn.addEventListener("click", () => {
        const nextView = btn.getAttribute("data-wb-members-view") === "manage" ? "manage" : "messages";
        if (cs.membersView === nextView) return;
        const latestChat = getChatById(chat.id) || chat;
        if (cs.membersView === "messages") {
          const curInput = bodyEl.querySelector("[data-wb-role-input]");
          if (curInput) {
            const curTarget = resolveRoleQuickTarget(latestChat, cs);
            cs.roleMsgDrafts.set(getRoleDraftKey(cs, curTarget), curInput.value);
          }
        }
        cs.membersView = nextView;
        renderMembersBody(latestChat, cs, bodyEl);
      });
    });
  }

  // ==================== Host Lifecycle Hooks Called by app.js ====================

  function onWorkspaceRendered() {
    if (!B) return;
    const activeView = B.state.activeView;
    const isCollab = activeView?.kind === "chat" && Boolean(activeView.id);

    if (!isCollab || B.state.splitView) {
      const prevCid = wb.activeChatId;
      if (prevCid) {
        resetInspectModeForChat(prevCid);
        hideNativeBrowserImmediately(prevCid, { force: true });
      }
      syncActiveChatSlotVisibility("");
      wb.activeChatId = isCollab ? activeView.id : "";
      syncHostLayout();
      updateTopbarWorkbenchButton();
      return;
    }

    const nextChatId = activeView.id;
    const chat = getChatById(nextChatId);
    if (!chat) {
      if (wb.activeChatId) {
        resetInspectModeForChat(wb.activeChatId);
        hideNativeBrowserImmediately(wb.activeChatId, { force: true });
      }
      syncActiveChatSlotVisibility("");
      wb.activeChatId = "";
      syncHostLayout();
      updateTopbarWorkbenchButton();
      return;
    }

    const prevChatId = wb.activeChatId;
    const chatChanged = prevChatId !== nextChatId;
    const paneEl = typeof document !== "undefined" ? document.getElementById("workbenchPane") : null;
    const wasPaneHidden = Boolean(paneEl?.classList?.contains?.("hidden"));
    const prevSlotForNext = getChatSlot(nextChatId);
    const wasSlotHidden = Boolean(prevSlotForNext?.slotEl?.classList?.contains?.("hidden"));

    if (chatChanged && prevChatId) {
      resetInspectModeForChat(prevChatId);
      hideNativeBrowserImmediately(prevChatId, { force: true });
    }

    wb.activeChatId = nextChatId;
    const chatOpen = isChatWorkbenchOpen(nextChatId);
    void hydrateBackgroundTabsIfNeeded(chat.id);

    const existingCs = wb.chatStates.get(nextChatId);
    if (existingCs) {
      syncChatResourcesToState(existingCs, chat);
      if (Array.isArray(chat.previewServers)) existingCs.previewServers = chat.previewServers;
      if (typeof chat.previewDomain === "string" && chat.previewDomain) existingCs.previewDomain = chat.previewDomain;
    }

    syncHostLayout();

    if (chatOpen) {
      const cs = getOrCreateChatState(chat.id);
      syncChatResourcesToState(cs, chat);
      if (Array.isArray(chat.previewServers)) cs.previewServers = chat.previewServers;
      if (typeof chat.previewDomain === "string" && chat.previewDomain) cs.previewDomain = chat.previewDomain;
      const existingSlot = getChatSlot(chat.id);
      const curActiveTab = cs.tabs.find((t) => t.id === cs.activeTabId);
      const activeContainerEmpty =
        curActiveTab?.kind === "browser"
          ? !existingSlot?.browserPanes?.get(curActiveTab.id)?.paneEl?.firstElementChild &&
            !existingSlot?.browserPanes?.get(curActiveTab.id)?.paneEl?.innerHTML
          : !existingSlot?.nonBrowserStageEl?.firstElementChild && !existingSlot?.nonBrowserStageEl?.innerHTML;
      const needsRenderOrReveal =
        chatChanged ||
        wasPaneHidden ||
        wasSlotHidden ||
        !existingSlot ||
        !existingSlot.bodyRenderKey ||
        activeContainerEmpty;
      if (needsRenderOrReveal) {
        const renderRes = renderWorkbenchShell({ forceBody: false });
        if (renderRes?.rendered) {
          triggerTabDataLoad(chat.id, cs.tabs.find((t) => t.id === cs.activeTabId));
        } else {
          onChatUpdated(chat, { syncWatches: false });
        }
      } else {
        onChatUpdated(chat, { syncWatches: false });
      }
      maybeHealMissingResources(cs, chat);
    } else {
      onChatUpdated(chat, { forceOverview: chatChanged, syncWatches: false });
    }
    updateTopbarWorkbenchButton();
  }

  const RESOURCES_HEAL_COOLDOWN_MS = 15000;
  function syncChatResourcesToState(cs, chat) {
    if (!cs || !chat || !Array.isArray(chat.resources)) return false;
    const hasCached = Array.isArray(cs.resourcesList) && cs.resourcesList.length > 0;
    const summaryTotal = Number(chat.resourceSummary?.total || 0);
    if (chat._summary ? hasCached || chat.resources.length === 0 : chat.resources.length === 0 && summaryTotal > 0) return false;
    cs.resourcesList = chat.resources;
    if (chat.resources.length > 0) { cs._resourcesHealAttempts = 0; cs._resourcesHealLastAt = 0; }
    return true;
  }

  function maybeHealMissingResources(cs, chat) {
    if (!cs || !chat?.id || cs.resourcesLoading) return false;
    const summaryTotal = Number(chat.resourceSummary?.total || 0);
    if (!(summaryTotal > 0)) return false;
    if ((Array.isArray(cs.resourcesList) && cs.resourcesList.length > 0) || (Array.isArray(chat.resources) && chat.resources.length > 0)) return false;
    const sig = `${summaryTotal}:${Number(chat.resourceSummary?.primaryTotal || 0)}`;
    if (cs._resourcesHealSig !== sig) { cs._resourcesHealSig = sig; cs._resourcesHealAttempts = 0; cs._resourcesHealLastAt = 0; }
    const now = Date.now();
    if (Number(cs._resourcesHealAttempts || 0) >= 2 || (cs._resourcesHealLastAt && now - cs._resourcesHealLastAt < RESOURCES_HEAL_COOLDOWN_MS)) return false;
    cs._resourcesHealLastAt = now;
    cs._resourcesHealAttempts = Number(cs._resourcesHealAttempts || 0) + 1;
    void loadResourcesAndServers(chat.id, { force: true, silent: false });
    return true;
  }

  function onChatUpdated(chat, { forceOverview = false, syncWatches = true } = {}) {
    if (!B || !chat) return;
    const cs = wb.chatStates.get(chat.id);
    let resourcesSynced = false;
    if (cs) {
      // Always sync live SSE resources, previewServers, and previewDomain onto chat state
      // so background automation iframes for non-active chats resolve local preview proxies accurately.
      resourcesSynced = syncChatResourcesToState(cs, chat);
      if (Array.isArray(chat.previewServers)) cs.previewServers = chat.previewServers;
      if (typeof chat.previewDomain === "string" && chat.previewDomain) cs.previewDomain = chat.previewDomain;
    }
    if (syncWatches && Array.isArray(chat.activeBrowserWatches)) {
      window.WorkbenchBrowserWatchUI?.setWatches?.(chat.id, chat.activeBrowserWatches);
      refreshBrowserWatchUi(chat.id);
    } else if (!syncWatches) {
      const watchUi = typeof window !== "undefined" ? window.WorkbenchBrowserWatchUI : null;
      if (
        watchUi &&
        Array.isArray(chat.activeBrowserWatches) &&
        chat.activeBrowserWatches.length > 0 &&
        !(watchUi.getActiveWatches?.(chat.id)?.length > 0) &&
        !wb.liveWatchTouchedChats.has(chat.id)
      ) {
        watchUi.setWatches?.(chat.id, chat.activeBrowserWatches);
      }
      refreshBrowserWatchUi(chat.id);
    }

    const isCurrent = B.state.activeView?.kind === "chat" && B.state.activeView.id === chat.id;
    if (!isCurrent || B.state.splitView) return;
    if (resourcesSynced) updateTopbarWorkbenchButton();
    const healCs = cs || (Number(chat.resourceSummary?.total || 0) > 0 ? getOrCreateChatState(chat.id) : null);
    if (healCs) maybeHealMissingResources(healCs, chat);

    if (cs) {
      // Refresh workspace switcher automatically if a dynamically spawned member added/changed a worktree or cwd
      const nextWsSig = computeWorkspacePathsSig(chat);
      if (cs.workspacesLoaded && cs.lastWorkspacePathsSig && cs.lastWorkspacePathsSig !== nextWsSig) {
        cs.workspacesLoaded = false;
        cs.lastWorkspacePathsSig = nextWsSig;
        void ensureWorkspacesLoaded(chat.id, { force: true }).then(() => {
          if (!isVisibleWorkbenchForChat(chat.id)) return;
          const curTab = cs.tabs.find((t) => t.id === cs.activeTabId);
          if (curTab && (curTab.kind === "review" || curTab.kind === "files")) {
            renderWorkbenchShell({ forceBody: true });
          }
        });
      }
    }

    if (!isChatWorkbenchOpen(chat.id)) {
      const host = document.querySelector("#primaryPane [data-wb-overview-host]");
      renderOverviewInto(chat, host, { force: forceOverview });
      return;
    }

    if (!cs || !isVisibleWorkbenchForChat(chat.id)) return;
    const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
    if (!activeTab) return;

    if (activeTab.kind === "members") {
      if ((cs.membersView || "messages") === "messages") {
        const slot = getChatSlot(chat.id);
        const stageEl = slot?.nonBrowserStageEl;
        if (stageEl?.querySelector("[data-wb-role-msg-view]")) {
          patchRoleMessagesView(chat, cs, stageEl);
          return;
        }
        if (stageEl) {
          renderMembersBody(chat, cs, stageEl);
          return;
        }
      }
      const editingId = B?.state?.chatEditingMember?.get(chat.id) || "";
      const activeForm = editingId
        ? queryChatSlot(chat.id, "[data-member-edit-form]")
        : null;
      const editingMemberStillExists = Boolean(
        editingId && (chat.members || []).some((m) => m.id === editingId),
      );
      if (
        editingId &&
        editingMemberStillExists &&
        activeForm &&
        activeForm.getAttribute("data-member-edit-form") === editingId
      ) {
        return;
      }
      if (editingId && !editingMemberStillExists) {
        B?.state?.chatEditingMember?.delete(chat.id);
      }
      const nextSig = computeMembersSig(chat);
      const unreadDot = queryChatSlot(chat.id, "[data-wb-msg-tab-unread]");
      if (unreadDot) {
        unreadDot.classList.toggle("hidden", getMemberRoleUnreadSet(chat).size === 0);
      }
      if (nextSig !== cs.lastMembersSig) {
        renderWorkbenchShell({ forceBody: true });
      }
    } else if (activeTab.kind === "resources" || activeTab.kind === "resource") {
      const nextResSig = JSON.stringify({
        d: chat.previewDomain || "",
        r: (getChatResources(chat, cs) || []).map((x) => `${x.id}:${x.subtype || ""}:${x.status}:${x.updatedAt}:${x.pinned}`),
        s: (getChatPreviewServers(chat, cs) || []).map((x) => `${x.id}:${x.status}:${x.url}:${x.domain || ""}`),
      });
      if (nextResSig !== cs.lastResSig) {
        cs.lastResSig = nextResSig;
        renderWorkbenchShell({ forceBody: true });
      }
    }
  }

  function onLiveTick(chat) {
    if (!chat || B?.state?.splitView) return;
    if (!(B?.state?.activeView?.kind === "chat" && B.state.activeView.id === chat.id)) return;
    if (isChatWorkbenchOpen(chat.id)) {
      const cs = wb.chatStates.get(chat.id);
      const activeTab = cs?.tabs?.find((t) => t.id === cs.activeTabId);
      if (activeTab?.kind === "members" && (cs.membersView || "messages") === "messages") {
        const slot = getChatSlot(chat.id);
        if (slot?.nonBrowserStageEl?.querySelector("[data-wb-role-msg-view]")) {
          patchRoleMessagesView(chat, cs, slot.nonBrowserStageEl);
        }
      }
      return;
    }
    const host = document.querySelector("#primaryPane [data-wb-overview-host]");
    if (host) renderOverviewInto(chat, host);
  }

  function toggleWorkbenchForChat(chatId, preferredKind = "") {
    const cid = chatId || getCurrentActiveChatId();
    if (!cid) return;
    if (!B?.state?.splitView && isChatWorkbenchOpen(cid) && wb.activeChatId === cid) {
      if (preferredKind) {
        const cs = getOrCreateChatState(cid);
        const cur = cs.tabs.find((t) => t.id === cs.activeTabId);
        if (cur?.kind === preferredKind) {
          hideWorkbench(cid);
          return;
        }
        openWorkbenchTab(cid, { kind: preferredKind, title: defaultTabTitle({ kind: preferredKind }) });
        return;
      }
      hideWorkbench(cid);
      return;
    }
    if (preferredKind) {
      openWorkbenchTab(cid, { kind: preferredKind, title: defaultTabTitle({ kind: preferredKind }) });
    } else {
      openWorkbench(cid);
    }
  }

  function openFileFromChat(chatId, rawPath) {
    const rawStr = String(rawPath || "").trim();
    const hadFileScheme = /^file:\/\//i.test(rawStr);
    let clean = rawStr.replace(/^file:\/\/(?:localhost)?/i, "").split("#")[0].trim();
    if (hadFileScheme) {
      clean = clean.split("?")[0].trim();
      try {
        clean = decodeURIComponent(clean);
      } catch {}
    }
    if (!clean) return;
    let absPath = clean;
    if (!absPath.startsWith("/") && !/^~(?:\/|$)/.test(absPath)) {
      const chat = getChatById(chatId);
      const cs = getOrCreateChatState(chatId);
      const cwd = getPrimaryCwd(chat, cs);
      if (cwd) absPath = `${cwd.replace(/\/+$/, "")}/${absPath.replace(/^\.\//, "")}`;
    }
    openWorkbenchTab(chatId, { kind: "file", path: absPath, title: pathBaseName(absPath) || "文件" });
  }

  function openUrlFromChat(chatId, url) {
    const clean = normalizeNavUrl(url);
    if (!clean) return;
    openWorkbenchTab(chatId, { kind: "browser", url: clean, title: shortUrlTitle(clean) });
  }

  function openReviewFromChat(chatId) {
    openWorkbenchTab(chatId, { kind: "review", title: "变更评审" });
  }

  function openTerminalFromChat(chatId) {
    openWorkbenchTab(chatId, { kind: "terminal", title: "终端" });
  }

  function onTerminalEvent(ev) {
    if (!ev) return;
    try {
      window.WorkbenchTerminalTab?.handleEvent?.(ev);
    } catch {}
  }

  // ==================== Global Listeners & Init ====================

  function init(bridge) {
    B = bridge;

    // Register Swift native browser event receiver
    window.__workbenchNativeBrowserEvent = (ev) => handleNativeBrowserEvent(ev);

    // Register Web proxy iframe element-picker, telemetry, and command-result receiver (same-origin only)
    window.addEventListener("message", (ev) => {
      if (ev.origin !== window.location.origin) return;
      if (!ev?.data || typeof ev.data !== "object") return;
      const msgOrigin = findIframeMessageOrigin(ev.source);
      if (ev.data.type === "workbench-element-picked" && ev.data.element) {
        if (msgOrigin.stale || !msgOrigin.chatId) return;
        const cs = wb.chatStates.get(msgOrigin.chatId);
        if (!cs) return;
        if (msgOrigin.source === "foreground" && msgOrigin.tabId && cs.activeTabId !== msgOrigin.tabId) return;
        const bView = getBrowserTabView(cs, msgOrigin.tabId || "");
        if (msgOrigin.source !== getDisplayedBrowserSlot(bView)) return;
        if (msgOrigin.source === "background" && !isWebBgIframeEligibleForChat(msgOrigin.chatId)) return;
        void handleElementPicked(msgOrigin.chatId, ev.data.element, ev.data.screenshotBase64 || "", msgOrigin.tabId || "");
        return;
      }
      if (ev.data.type === "workbench-inspect-mode-changed") {
        if (msgOrigin.stale || !msgOrigin.chatId) return;
        const targetCid = msgOrigin.chatId;
        const cs = targetCid ? wb.chatStates.get(targetCid) : null;
        if (!cs) return;
        if (msgOrigin.source === "foreground" && msgOrigin.tabId && cs.activeTabId !== msgOrigin.tabId) return;
        const bt =
          msgOrigin.source === "foreground" && msgOrigin.tabId
            ? cs.browserTabs?.get(msgOrigin.tabId) || null
            : getActiveOrPendingBrowserTabState(cs);
        if (!bt) return;
        if (msgOrigin.source !== getDisplayedBrowserSlot(bt.view)) return;
        if (msgOrigin.source === "background" && !isWebBgIframeEligibleForChat(targetCid)) return;
        bt.inspectMode = Boolean(ev.data.enabled);
        updateBrowserToolbarInPlace(cs, targetCid, { tabId: bt.tabId });
        return;
      }
      if (ev.data.type === "workbench-proxy-nav") {
        const targetCid = msgOrigin.chatId;
        if (!targetCid) return;
        const cs = wb.chatStates.get(targetCid);
        if (!cs) return;
        const rawNavUrl = String(ev.data.url || "").trim();
        const decodedNavUrl = decodeBrowserProxyUrl(rawNavUrl);
        const nextUrl = normalizeNavUrl(decodedNavUrl || rawNavUrl);
        const rawTitle = typeof ev.data.title === "string" ? ev.data.title.trim() : "";
        if (!nextUrl && !rawTitle) return;

        if (msgOrigin.source === "background") {
          const shared = cs.browserShared;
          const isMultiBg = Boolean(shared.bgTabs instanceof Map && shared.bgTabs.size > 0);
          const bgTabId = msgOrigin.tabId || "";
          const bgEntry = getBgIframeEntry(targetCid, bgTabId);
          const resolvedBgTabId = bgTabId || bgEntry?.bgTabId || shared.activeBgTabId || "bg-1";
          const existingBg = shared.bgTabs?.get(resolvedBgTabId) || null;
          const prevBgUrl = bgEntry?.url || (isMultiBg ? existingBg?.url || "" : existingBg?.url || shared.bgUrl || "");
          const fallbackBgTitle = isMultiBg ? existingBg?.title || "" : existingBg?.title || shared.bgTitle || "";
          if (bgEntry && nextUrl) bgEntry.url = nextUrl;
          const effectiveUrl = nextUrl || prevBgUrl;
          const effectiveTitle =
            rawTitle ||
            (nextUrl && nextUrl !== prevBgUrl
              ? shortUrlTitle(nextUrl)
              : fallbackBgTitle || (effectiveUrl ? shortUrlTitle(effectiveUrl) : ""));
          if (shared.bgTabs instanceof Map && shared.bgTabs.has(resolvedBgTabId)) {
            const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
            upsertLocalBgTab(
              cs,
              resolvedBgTabId,
              {
                ...(effectiveUrl ? { url: effectiveUrl } : {}),
                ...(effectiveTitle ? { title: effectiveTitle } : {}),
                loading: false,
              },
              { makeActive: false },
            );
            reconcileBackgroundWorkbenchTabs(targetCid, {
              activeCommand: false,
              prevActiveBgTabId,
              allowAutoFollowSwitch: false,
            });
          } else {
            if (nextUrl) shared.bgUrl = nextUrl;
            if (effectiveTitle) shared.bgTitle = effectiveTitle;
            shared.bgLoading = false;
            shared.bgUpdatedAt = Date.now();
            applyBackgroundUpdateToBrowserTabs(targetCid, { activeCommand: false });
          }
          sendNavStateTelemetry(
            targetCid,
            { url: effectiveUrl, title: effectiveTitle, loading: false },
            { source: "background", ...(isMultiBg || shared.bgTabs?.has(resolvedBgTabId) ? { tabId: resolvedBgTabId } : {}) },
          );
          return;
        }

        const targetTabId = msgOrigin.tabId || (!msgOrigin.stale ? cs.activeTabId : "");
        if (!targetTabId) return;
        const targetTab = cs.tabs.find((t) => t && t.id === targetTabId && t.kind === "browser") || null;
        const bt = cs.browserTabs?.get(targetTabId) || null;
        if (!targetTab || !bt) return;

        // Hydrated Web background tab rendered via fallback foreground iframe: route nav updates back to its bound bg tab
        if (isViewingBackground(bt.view) && bt.boundBgTabId) {
          const shared = cs.browserShared;
          const bgTid = bt.boundBgTabId;
          const existingBg = shared.bgTabs?.get(bgTid) || null;
          const prevBgUrl = existingBg?.url || getDisplayedBrowserUrl(bt.view) || "";
          const effectiveUrl = nextUrl || prevBgUrl;
          const effectiveTitle =
            rawTitle ||
            (nextUrl && nextUrl !== prevBgUrl
              ? shortUrlTitle(nextUrl)
              : existingBg?.title || (effectiveUrl ? shortUrlTitle(effectiveUrl) : ""));
          if (shared.bgTabs instanceof Map && shared.bgTabs.has(bgTid)) {
            const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
            upsertLocalBgTab(
              cs,
              bgTid,
              {
                ...(effectiveUrl ? { url: effectiveUrl } : {}),
                ...(effectiveTitle ? { title: effectiveTitle } : {}),
                loading: false,
              },
              { makeActive: false },
            );
            reconcileBackgroundWorkbenchTabs(targetCid, {
              activeCommand: false,
              prevActiveBgTabId,
              allowAutoFollowSwitch: false,
            });
          }
          updateBrowserToolbarInPlace(cs, targetCid, { tabId: targetTabId, syncBounds: false });
          sendNavStateTelemetry(
            targetCid,
            { url: effectiveUrl, title: effectiveTitle, loading: false },
            { source: "background", tabId: bgTid },
          );
          return;
        }

        const prevUrl = bt.url;
        if (nextUrl) {
          bt.url = nextUrl;
          bt.error = "";
          if (!isViewingBackground(bt.view)) {
            targetTab.url = nextUrl;
          }
        }
        if (rawTitle) {
          bt.title = rawTitle;
        } else if (nextUrl && nextUrl !== prevUrl) {
          bt.title = shortUrlTitle(nextUrl);
        }
        bt.loading = false;
        // Strictly in-place update: never trigger renderWorkbenchShell or reload iframe
        updateBrowserToolbarInPlace(cs, targetCid, { tabId: targetTabId, syncBounds: false });
        sendNavStateTelemetry(
          targetCid,
          { url: bt.url, title: bt.title || shortUrlTitle(bt.url), loading: false },
          { source: "foreground", tabId: targetTabId },
        );
        return;
      }
      if (ev.data.type === "workbench-proxy-open") {
        if (msgOrigin.stale || !msgOrigin.chatId) return;
        const targetCid = msgOrigin.chatId;
        const cs = wb.chatStates.get(targetCid);
        if (!cs) return;
        if (msgOrigin.source === "foreground" && msgOrigin.tabId && cs.activeTabId !== msgOrigin.tabId) return;
        if (msgOrigin.source === "background" && !isWebBgIframeEligibleForChat(targetCid)) return;
        const rawOpenUrl = String(ev.data.url || "").trim();
        const decodedOpenUrl = decodeBrowserProxyUrl(rawOpenUrl);
        const safeUrl = normalizeNavUrl(decodedOpenUrl || rawOpenUrl);
        if (!safeUrl) return;

        if (ev.data.newTab) {
          openWorkbenchTab(
            targetCid,
            { kind: "browser", url: safeUrl, title: shortUrlTitle(safeUrl), newTab: true },
            { replaceLauncher: false },
          );
          return;
        }

        const chat = getChatById(targetCid);
        const servers = getChatPreviewServers(chat, cs);
        const iframeInfo = buildIframeSrcForUrl(safeUrl, servers);

        if (msgOrigin.source === "background") {
          const shared = cs.browserShared;
          const isMultiBg = Boolean(shared.bgTabs instanceof Map && shared.bgTabs.size > 0);
          const bgTid = msgOrigin.tabId || shared.activeBgTabId || "bg-1";
          const bgEntry = getOrCreateBgIframe(targetCid, bgTid);
          bgEntry.url = safeUrl;
          bgEntry.src = iframeInfo.src;
          bgEntry.proxied = Boolean(iframeInfo.proxied);
          bgEntry.serverId = iframeInfo.server?.id || "";
          bgEntry.iframe.src = iframeInfo.src;
          if (shared.bgTabs instanceof Map && shared.bgTabs.has(bgTid)) {
            const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
            upsertLocalBgTab(
              cs,
              bgTid,
              { url: safeUrl, title: "", allowEmptyTitle: true, loading: true, error: "" },
              { makeActive: !shared.activeBgTabId, touch: true },
            );
            reconcileBackgroundWorkbenchTabs(targetCid, {
              activeCommand: false,
              prevActiveBgTabId,
              allowAutoFollowSwitch: false,
            });
          } else {
            shared.bgUrl = safeUrl;
            shared.bgTitle = shortUrlTitle(safeUrl);
            shared.bgLoading = true;
            shared.bgError = "";
            shared.bgUpdatedAt = Date.now();
            applyBackgroundUpdateToBrowserTabs(targetCid, { activeCommand: false });
          }
          syncWebBgIframeBounds(targetCid);
          sendNavStateTelemetry(
            targetCid,
            { url: safeUrl, title: shortUrlTitle(safeUrl), loading: true },
            { source: "background", ...(isMultiBg || shared.bgTabs?.has(bgTid) ? { tabId: bgTid } : {}) },
          );
          return;
        }

        const targetTabId = msgOrigin.tabId || cs.activeTabId;
        const targetTab = cs.tabs.find((t) => t && t.id === targetTabId && t.kind === "browser") || null;
        const bt = targetTab ? cs.browserTabs?.get(targetTab.id) || null : null;
        if (!targetTab || !bt) {
          openWorkbenchTab(targetCid, { kind: "browser", url: safeUrl, title: shortUrlTitle(safeUrl) });
          return;
        }
        // Hydrated Web background tab rendered via fallback foreground iframe: stay bound to background tab without hijacking activeBgTabId
        if (isViewingBackground(bt.view) && bt.boundBgTabId) {
          const shared = cs.browserShared;
          const bgTid = bt.boundBgTabId;
          const fgIframe = queryBrowserPane(targetCid, targetTab.id, "[data-wb-browser-iframe]");
          if (fgIframe) {
            const slot = getChatSlot(targetCid);
            const paneEntry = slot?.browserPanes?.get(targetTab.id) || null;
            if (paneEntry) paneEntry.savedIframeScroll = null;
            fgIframe.src = iframeInfo.src;
            if (typeof fgIframe.setAttribute === "function") {
              fgIframe.setAttribute("src", iframeInfo.src);
            }
          }
          if (shared.bgTabs instanceof Map && shared.bgTabs.has(bgTid)) {
            const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
            upsertLocalBgTab(
              cs,
              bgTid,
              { url: safeUrl, title: "", allowEmptyTitle: true, loading: true, error: "" },
              { makeActive: !shared.activeBgTabId, touch: true },
            );
            reconcileBackgroundWorkbenchTabs(targetCid, {
              activeCommand: false,
              prevActiveBgTabId,
              allowAutoFollowSwitch: false,
            });
          }
          updateBrowserToolbarInPlace(cs, targetCid, { tabId: targetTab.id, syncBounds: false });
          sendNavStateTelemetry(
            targetCid,
            { url: safeUrl, title: shortUrlTitle(safeUrl), loading: true },
            { source: "background", tabId: bgTid },
          );
          return;
        }
        setBrowserViewingBackground(targetCid, false, targetTab.id);
        bt.url = safeUrl;
        bt.title = shortUrlTitle(safeUrl);
        bt.error = "";
        bt.loading = true;
        bt.serversDrawerOpen = false;
        targetTab.url = safeUrl;
        const fgIframe = queryBrowserPane(targetCid, targetTab.id, "[data-wb-browser-iframe]");
        if (fgIframe) {
          const slot = getChatSlot(targetCid);
          const paneEntry = slot?.browserPanes?.get(targetTab.id) || null;
          if (paneEntry) paneEntry.savedIframeScroll = null;
          fgIframe.src = iframeInfo.src;
          if (typeof fgIframe.setAttribute === "function") {
            fgIframe.setAttribute("src", iframeInfo.src);
          }
          updateBrowserToolbarInPlace(cs, targetCid, { tabId: targetTab.id, syncBounds: false });
          sendNavStateTelemetry(
            targetCid,
            { url: safeUrl, title: bt.title, loading: true },
            { source: "foreground", tabId: targetTab.id },
          );
        } else {
          bt.navNonce++;
          targetTab.title = normalizeStandardTabTitle("browser", bt.title);
          renderWorkbenchShell({ forceBody: true });
        }
        return;
      }
      if (ev.data.type === "workbench-browser-telemetry") {
        const targetCid = msgOrigin.chatId;
        if (targetCid && Array.isArray(ev.data.events) && ev.data.events.length) {
          ingestLocalTelemetry(targetCid, ev.data.events, { source: msgOrigin.source });
        }
        return;
      }
      if (ev.data.type === "workbench-browser-cmd-result" && ev.data.cmdId) {
        const pending = wb.pendingIframeCommands.get(ev.data.cmdId);
        if (pending) {
          clearTimeout(pending.timer);
          wb.pendingIframeCommands.delete(ev.data.cmdId);
          if (ev.data.ok === false) pending.reject(new Error(ev.data.error || "Iframe browser command failed"));
          else pending.resolve(ev.data.result ?? null);
        }
      }
    });

    // Global resize / visibility / click-outside
    window.addEventListener("resize", () => {
      wb.width = clampWidth(wb.width);
      const ws = document.getElementById("workspaceMain");
      if (ws && isWorkbenchVisibleForActiveView()) {
        ws.style.setProperty("--wb-width", `${wb.width}px`);
        fitTerminalForSlot(getChatSlot(wb.activeChatId));
      }
      syncNativeBrowserBounds();
    });

    document.addEventListener("visibilitychange", () => syncNativeBrowserBounds({ force: true }));

    document.addEventListener("click", (ev) => {
      const target = ev?.target;
      const hit = (sel) => Boolean(target && typeof target.closest === "function" && target.closest(sel));
      if (wb.overviewMenuOpen && !hit("[data-ov-menu],[data-ov-menu-btn]")) {
        wb.overviewMenuOpen = false;
        document.querySelectorAll("[data-ov-menu]").forEach((m) => m.classList.add("hidden"));
      }
      const activeSlotEl = getChatSlotEl(wb.activeChatId);
      if (activeSlotEl) {
        let closedBrowserOverlay = false;
        activeSlotEl.querySelectorAll("[data-wb-omni-menu]:not(.hidden)").forEach((m) => {
          if (!hit("[data-wb-omni-menu],[data-wb-omni-menu-btn]")) m.classList.add("hidden");
        });
        activeSlotEl.querySelectorAll("[data-wb-browser-more-menu]:not(.hidden)").forEach((m) => {
          if (!hit("[data-wb-browser-more-menu],[data-wb-browser-more-btn]")) {
            m.classList.add("hidden");
            activeSlotEl.querySelectorAll("[data-wb-browser-more-btn]").forEach((b) => b.setAttribute("aria-expanded", "false"));
            closedBrowserOverlay = true;
          }
        });
        activeSlotEl.querySelectorAll("[data-wb-softlock-menu]:not(.hidden)").forEach((m) => {
          if (!hit("[data-wb-softlock-menu],[data-wb-softlock-btn]")) {
            m.classList.add("hidden");
            activeSlotEl.querySelectorAll("[data-wb-softlock-btn]").forEach((b) => b.setAttribute("aria-expanded", "false"));
            closedBrowserOverlay = true;
          }
        });
        activeSlotEl.querySelectorAll("[data-wb-url-dropdown]:not(.hidden)").forEach((m) => {
          if (!hit("[data-wb-url-dropdown],[data-wb-url-drop-btn]")) {
            m.classList.add("hidden");
            closedBrowserOverlay = true;
          }
        });
        if (closedBrowserOverlay) {
          syncNativeBrowserBounds({ force: true });
        }
      }
      if (wb.activeChatId) {
        const curCs = wb.chatStates.get(wb.activeChatId);
        if (curCs?.diffBranchDropdownOpen && !hit("[data-wb-branch-popover],[data-wb-branch-btn]")) {
          curCs.diffBranchDropdownOpen = false;
          rerenderIfActive(wb.activeChatId, "review");
        }
      }
    });

    document.addEventListener("keydown", (ev) => {
      if (ev?.key !== "Escape") return;
      if (wb.overviewMenuOpen) {
        wb.overviewMenuOpen = false;
        document.querySelectorAll("[data-ov-menu]").forEach((m) => m.classList.add("hidden"));
      }
      if (wb.activeChatId) {
        closeSlotDropdowns(wb.activeChatId, { syncBounds: true });
        const curCs = wb.chatStates.get(wb.activeChatId);
        if (curCs?.diffBranchDropdownOpen) {
          curCs.diffBranchDropdownOpen = false;
          rerenderIfActive(wb.activeChatId, "review");
        }
      }
    });

    // Watch modal / popover class changes automatically so native WKWebView NEVER overlaps dialogs!
    // Paused (disconnected) whenever there is no active native browser or iframe overlay.
    if (typeof MutationObserver !== "undefined" && !wb.mutationObserver) {
      wb.mutationObserver = new MutationObserver((records) => {
        if (!shouldObserveOverlayMutations()) {
          syncOverlayMutationObserver();
          return;
        }
        let relevant = false;
        for (let i = 0; i < records.length; i++) {
          const t = records[i].target;
          if (!t || t === document.body) {
            relevant = true;
            break;
          }
          if (t instanceof Element) {
            if (
              t.closest("#sidebarCategories, #logConsole, #auditList, [data-timeline-scroll]") &&
              !t.matches(".modal-backdrop, .cref-modal-backdrop, .popover-menu, .sc-popover, .sidebar-ctx-menu, [data-t3-popover], [data-slash-popover], [data-mention-popover], [data-queue-popover]")
            ) {
              continue;
            }
            relevant = true;
            break;
          }
        }
        if (relevant) scheduleNativeBrowserBoundsSync();
      });
      syncOverlayMutationObserver();
    }

    // 1-second timer for Overview card elapsed time (early-return when no busy member)
    setInterval(() => {
      if (isWorkbenchVisibleForActiveView() || (typeof document !== "undefined" && document.hidden)) return;
      const activeCid = getCurrentActiveChatId();
      const activeChat = activeCid ? getChatById(activeCid) : null;
      const hasBusy =
        Array.isArray(activeChat?.members) &&
        activeChat.members.some((m) => Boolean(m?.runtime?.busy || m?.runtime?.inTurn));
      if (!hasBusy) return;
      const el = document.querySelector("#primaryPane [data-ov-elapsed]");
      if (el) {
        const start = Number(el.getAttribute("data-ov-start") || 0);
        if (start > 0) {
          const next = `耗时 ${fmtCompactElapsed(Date.now() - start)}`;
          if (el.textContent !== next) el.textContent = next;
        }
      }
      document.querySelectorAll("#primaryPane [data-ov-worker-elapsed]").forEach((wEl) => {
        const start = Number(wEl.getAttribute("data-ov-start") || 0);
        if (start > 0) {
          const next = fmtCompactElapsed(Date.now() - start);
          if (wEl.textContent !== next) wEl.textContent = next;
        }
      });
    }, 1000);
  }

  function onPreviewServerEvent(payload) {
    if (!payload || !payload.chatId) return;
    const cs = wb.chatStates.get(payload.chatId);
    if (!cs) return;
    if (payload.server) {
      const baseList = getChatPreviewServers(getChatById(payload.chatId), cs);
      const list = Array.isArray(baseList) ? [...baseList] : [];
      const idx = list.findIndex((s) => s.id === payload.server.id);
      if (idx >= 0) list[idx] = payload.server;
      else list.unshift(payload.server);
      cs.previewServers = list;
    }
    const sid = payload.serverId || payload.server?.id;
    if (sid && (payload.event === "log" || payload.line || payload.text)) {
      return;
    }
    if (isVisibleWorkbenchForChat(payload.chatId)) {
      const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
      const activeBt = activeTab?.kind === "browser" ? ensureBrowserTabState(cs, activeTab.id) : null;
      const activeBView = activeBt ? activeBt.view : cs.browser;
      if (activeTab?.kind === "resources" || (activeTab?.kind === "browser" && !getDisplayedBrowserUrl(activeBView))) {
        renderWorkbenchShell({ forceBody: true });
      } else if (activeTab?.kind === "browser") {
        if (!isNativeBrowser() && !isViewingBackground(activeBView) && activeBt?.url) {
          const matched = matchPreviewServerForUrl(activeBt.url, cs.previewServers);
          const iframe = queryBrowserPane(payload.chatId, activeTab.id, "[data-wb-browser-iframe]");
          const curSrc = String(iframe?.getAttribute?.("src") || "");
          const wantPrefix = matched ? `${PREVIEW_PROXY_PREFIX}${encodeURIComponent(matched.id)}/` : "";
          const wantBrowserProxy = !wantPrefix && Boolean(buildBrowserProxyUrl(activeBt.url));
          if (iframe && ((wantPrefix && !curSrc.startsWith(wantPrefix)) || (wantBrowserProxy && !isProxiedBrowserSrc(curSrc)))) {
            activeBt.navNonce++;
            renderWorkbenchShell({ forceBody: true });
          }
        }
      }
    } else {
      refreshOverviewIfCurrent(payload.chatId);
    }
  }

  function onResourceUpdatedEvent(payload) {
    if (!payload || !payload.chatId) return;
    const cs = wb.chatStates.get(payload.chatId);
    if (!cs) return;
    if (payload.resource?.logFile) cs.fileCache.delete(payload.resource.logFile);
    if (Array.isArray(payload.resources)) {
      cs.resourcesList = payload.resources; cs._resourcesAuthoritative = true;
    } else if (payload.removedId && Array.isArray(cs.resourcesList)) {
      cs.resourcesList = cs.resourcesList.filter((r) => r.id !== payload.removedId); if (!cs.resourcesList.length) cs._resourcesAuthoritative = true;
    } else if (payload.resource && Array.isArray(cs.resourcesList)) {
      const idx = cs.resourcesList.findIndex((r) => r.id === payload.resource.id);
      if (idx >= 0) cs.resourcesList[idx] = payload.resource;
      else cs.resourcesList.unshift(payload.resource);
    }
    rerenderIfActive(payload.chatId, "resources");
    rerenderIfActive(payload.chatId, "resource");
    refreshOverviewIfCurrent(payload.chatId);
  }

  // ==================== Real-Time Agent Browser Command Executor ====================

  function sleepMs(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function describeBrowserAction(action, params = {}) {
    switch (action) {
      case "navigate": return `打开 ${params?.url || "页面"}`;
      case "reload": return "刷新页面";
      case "back": return "后退";
      case "forward": return "前进";
      case "state": return "读取页面状态";
      case "dom": return `读取 DOM (${params?.mode || "interactive"})`;
      case "click": return `点击 ${params?.selector || params?.text || "元素"}`;
      case "type":
      case "fill": return `输入到 ${params?.selector || "输入框"}`;
      case "select": return `选择 ${params?.selector || "选项"}`;
      case "scroll": return "滚动页面";
      case "press_key": return `按键 ${params?.key || ""}`;
      case "wait_for": return `等待 ${params?.selector || params?.text || "目标"}`;
      case "eval": return "执行页面脚本";
      case "screenshot": return "截取页面快照";
      default: return action || "执行中";
    }
  }

  function waitForIframeLoad(iframe, timeoutMs = 10000) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        iframe.removeEventListener("load", finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      iframe.addEventListener("load", finish, { once: true });
    });
  }

  // ==================== Offscreen Background Automation Iframe Pool (Web Mode) ====================

  function hideWebBgIframeOffscreen(entry) {
    if (!entry?.iframe) return;
    const iframe = entry.iframe;
    iframe.style.position = "fixed";
    iframe.style.left = "-10000px";
    iframe.style.top = "-10000px";
    iframe.style.width = "1280px";
    iframe.style.height = "800px";
    iframe.style.border = "none";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";
    iframe.style.zIndex = "-1";
    iframe.style.background = "#ffffff";
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("tabindex", "-1");
    entry.mirrored = false;
    entry.lastRectKey = "";
  }

  function getWebBgIframeOverlayZIndex() {
    let z = 28;
    try {
      const pane = typeof document !== "undefined" ? document.getElementById("workbenchPane") : null;
      if (pane && typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const parsed = Number.parseInt(window.getComputedStyle(pane).zIndex, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          z = Math.min(150, Math.max(28, parsed + 1));
        }
      }
    } catch {}
    return z;
  }

  function isWebBgIframeEligibleForChat(chatId) {
    if (isNativeBrowser()) return false;
    const cid = String(chatId || "").trim();
    if (!cid || !isVisibleWorkbenchForChat(cid)) return false;
    const cs = wb.chatStates.get(cid);
    if (!cs) return false;
    const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
    if (activeTab?.kind !== "browser") return false;
    const bt = cs.browserTabs?.get(activeTab.id) || getActiveOrPendingBrowserTabState(cs);
    if (isRemoteNativeStreamActive(bt)) return false;
    const b = getBrowserTabView(cs, activeTab.id);
    if (!isViewingBackground(b) || b.serversDrawerOpen) return false;
    const viewport = queryBrowserPane(cid, activeTab.id, "[data-wb-browser-viewport]");
    const viewportRect = viewport?.getBoundingClientRect?.() || null;
    if (hasBlockingOverlayOpen(cid, viewportRect)) return false;
    return true;
  }

  function bgIframeKey(chatId, bgTabId = "") {
    const cid = String(chatId || "").trim();
    const tid = String(bgTabId || "").trim() || "bg-1";
    return `${cid}::${tid}`;
  }

  function getBgIframeEntry(chatId, bgTabId = "") {
    const cid = String(chatId || "").trim();
    if (!cid) return null;
    const tid = String(bgTabId || "").trim();
    if (tid) {
      return wb.bgIframes.get(bgIframeKey(cid, tid)) || null;
    }
    const cs = wb.chatStates.get(cid);
    const activeBgId = String(cs?.browserShared?.activeBgTabId || "").trim();
    if (activeBgId) {
      const hit = wb.bgIframes.get(bgIframeKey(cid, activeBgId));
      if (hit) return hit;
    }
    const defaultHit = wb.bgIframes.get(bgIframeKey(cid, "bg-1"));
    if (defaultHit) return defaultHit;
    for (const entry of wb.bgIframes.values()) {
      if (entry?.chatId === cid) return entry;
    }
    return null;
  }

  function syncWebBgIframeBounds(targetChatId = "") {
    if (isNativeBrowser()) return false;
    if (wb.bgIframes.size === 0) return false;

    const activeCid = isWorkbenchVisibleForActiveView() ? getCurrentActiveChatId() : "";
    let wantBgTabId = "";
    if (activeCid && isWebBgIframeEligibleForChat(activeCid)) {
      const cs = wb.chatStates.get(activeCid);
      const activeTabId = cs?.activeTabId || "";
      const activeView = getBrowserTabView(cs, activeTabId);
      wantBgTabId = getEffectiveBgTabIdForView(activeView) || "bg-1";
    }
    let anyVisible = false;

    for (const entry of wb.bgIframes.values()) {
      if (!entry?.iframe) continue;
      const cid = entry.chatId;
      const isCandidate = Boolean(
        activeCid &&
          cid === activeCid &&
          wantBgTabId &&
          entry.bgTabId === wantBgTabId &&
          (!targetChatId || targetChatId === cid || activeCid === cid),
      );
      if (isCandidate && entry.src && isWebBgIframeEligibleForChat(cid)) {
        const cs = wb.chatStates.get(cid);
        const activeTabId = cs?.activeTabId || "";
        const viewport = queryBrowserPane(cid, activeTabId, "[data-wb-browser-viewport]");
        const r = viewport?.getBoundingClientRect?.();
        if (r && r.width >= 20 && r.height >= 20) {
          const left = Math.round(r.left);
          const top = Math.round(r.top);
          const width = Math.round(r.width);
          const height = Math.round(r.height);
          const zIndex = getWebBgIframeOverlayZIndex();
          const pointerEvents = wb.isDraggingLayout ? "none" : "auto";
          const iframe = entry.iframe;
          iframe.style.position = "fixed";
          iframe.style.left = `${left}px`;
          iframe.style.top = `${top}px`;
          iframe.style.width = `${width}px`;
          iframe.style.height = `${height}px`;
          iframe.style.border = "none";
          iframe.style.background = "#ffffff";
          iframe.style.opacity = "1";
          iframe.style.pointerEvents = pointerEvents;
          iframe.style.zIndex = String(zIndex);
          iframe.removeAttribute("aria-hidden");
          iframe.removeAttribute("tabindex");
          entry.mirrored = true;
          entry.lastRectKey = `${left}:${top}:${width}:${height}:${zIndex}:${pointerEvents}`;
          anyVisible = true;
          continue;
        }
      }
      hideWebBgIframeOffscreen(entry);
    }

    if (wb.bgHostEl) {
      if (anyVisible) wb.bgHostEl.removeAttribute("aria-hidden");
      else wb.bgHostEl.setAttribute("aria-hidden", "true");
    }
    return anyVisible;
  }

  function ensureBgAutomationHost() {
    if (typeof document === "undefined" || !document.body) return null;
    if (wb.bgHostEl && typeof document.body.contains === "function" && document.body.contains(wb.bgHostEl)) {
      return wb.bgHostEl;
    }
    let host = typeof document.getElementById === "function" ? document.getElementById("workbenchBgAutomationHost") : null;
    if (!host) {
      host = document.createElement("div");
      host.id = "workbenchBgAutomationHost";
      host.setAttribute("aria-hidden", "true");
      host.setAttribute("data-workbench-bg-host", "1");
      // Keep host non-stacking & transparent so child fixed iframes can mirror over viewport without reparenting.
      // IMPORTANT: NEVER use `position:fixed` on the host — Chromium/Blink & WebKit create a stacking context
      // (z=0) for `position:fixed` even when `z-index:auto`, trapping child `z-index:28` iframes below workbench layers.
      // Desktop `.wb-shell` stays non-stacking so `.wb-resizer` (z=35) and `.wb-devtools-resizer` (z=29) remain above `bgIframe` (z=28).
      host.style.cssText =
        "position:absolute;left:0;top:0;width:0;height:0;overflow:visible;pointer-events:none;";
      document.body.appendChild(host);
    }
    wb.bgHostEl = host;
    return host;
  }

  function getOrCreateBgIframe(chatId, bgTabId = "") {
    const cid = String(chatId || "").trim();
    if (!cid) throw new Error("Missing chatId for background automation iframe");
    const csExisting = wb.chatStates.get(cid);
    const resolvedBgTabId =
      String(bgTabId || "").trim() || String(csExisting?.browserShared?.activeBgTabId || "").trim() || "bg-1";
    const key = bgIframeKey(cid, resolvedBgTabId);
    const existing = wb.bgIframes.get(key);
    if (existing?.iframe) {
      const host = ensureBgAutomationHost();
      if (host && typeof host.contains === "function" && host.contains(existing.iframe)) {
        return existing;
      }
      if (host && existing.iframe.parentNode === host) {
        return existing;
      }
    }
    const host = ensureBgAutomationHost();
    if (!host) throw new Error("后台自动化容器不可用");
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-workbench-bg-iframe", cid);
    iframe.setAttribute("data-workbench-bg-tab", resolvedBgTabId);
    iframe.setAttribute("allow", "clipboard-read; clipboard-write");

    const entry = {
      key,
      chatId: cid,
      bgTabId: resolvedBgTabId,
      iframe,
      url: "",
      src: "",
      proxied: false,
      serverId: "",
      mirrored: false,
      lastRectKey: "",
    };
    hideWebBgIframeOffscreen(entry);

    iframe.addEventListener("load", () => {
      if (!entry.url) return;
      const cs = wb.chatStates.get(cid);
      if (!cs) return;
      const shared = cs.browserShared;
      const isMultiBg = Boolean(shared.bgTabs instanceof Map && shared.bgTabs.size > 0);
      const existingBg = shared.bgTabs?.get(resolvedBgTabId) || null;
      const prevUrl = entry.url;
      const decodedUrl = extractProxiedUrlFromIframe(iframe);
      if (decodedUrl) {
        entry.url = decodedUrl;
      }
      let docTitle = "";
      try {
        if (iframe.contentDocument?.title) docTitle = String(iframe.contentDocument.title).trim();
      } catch {}
      const fallbackTitle = isMultiBg
        ? existingBg?.title || shortUrlTitle(entry.url)
        : existingBg?.title || shared.bgTitle || shortUrlTitle(entry.url);
      const title =
        docTitle ||
        (decodedUrl && decodedUrl !== prevUrl
          ? shortUrlTitle(decodedUrl)
          : fallbackTitle);
      if (shared.bgTabs instanceof Map && shared.bgTabs.has(resolvedBgTabId)) {
        const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
        upsertLocalBgTab(cs, resolvedBgTabId, { url: entry.url, title, loading: false }, { makeActive: false });
        reconcileBackgroundWorkbenchTabs(cid, {
          activeCommand: false,
          prevActiveBgTabId,
          allowAutoFollowSwitch: false,
        });
      } else {
        if (decodedUrl) shared.bgUrl = decodedUrl;
        shared.bgTitle = title;
        shared.bgLoading = false;
        shared.bgUpdatedAt = Date.now();
        applyBackgroundUpdateToBrowserTabs(cid, { activeCommand: false });
      }
      sendNavStateTelemetry(
        cid,
        { url: entry.url || (isMultiBg ? existingBg?.url || "" : shared.bgUrl), title, loading: false },
        { source: "background", ...(isMultiBg || shared.bgTabs?.has(resolvedBgTabId) ? { tabId: resolvedBgTabId } : {}) },
      );
      const activeBt = getActiveOrPendingBrowserTabState(cs);
      if (activeBt?.inspectMode && isWebBgIframeEligibleForChat(cid)) {
        const activeWantBg = getEffectiveBgTabIdForView(activeBt.view) || "bg-1";
        if (activeWantBg === resolvedBgTabId) {
          try {
            iframe.contentWindow?.postMessage({ type: "workbench-inspect-mode", enabled: true }, window.location.origin);
          } catch {}
        }
      }
    });

    host.appendChild(iframe);
    wb.bgIframes.set(key, entry);
    syncOverlayMutationObserver();
    return entry;
  }

  function destroyBgIframe(chatId, bgTabId = "") {
    const cid = String(chatId || "").trim();
    if (!cid) return;
    const tid = String(bgTabId || "").trim();
    const toDestroy = [];
    if (tid) {
      const key = bgIframeKey(cid, tid);
      const hit = wb.bgIframes.get(key);
      if (hit) toDestroy.push([key, hit]);
    } else {
      for (const [k, entry] of wb.bgIframes.entries()) {
        if (entry?.chatId === cid) toDestroy.push([k, entry]);
      }
    }
    if (toDestroy.length === 0) return;

    for (const [k, entry] of toDestroy) {
      wb.bgIframes.delete(k);
      try {
        entry.url = "";
        entry.src = "";
        entry.mirrored = false;
        entry.lastRectKey = "";
        if (entry.iframe) {
          try { entry.iframe.src = "about:blank"; } catch {}
          if (typeof entry.iframe.remove === "function") entry.iframe.remove();
          else if (entry.iframe.parentNode) entry.iframe.parentNode.removeChild(entry.iframe);
        }
      } catch {}
    }
    syncOverlayMutationObserver();

    if (wb.bgHostEl) {
      let anyVisible = false;
      for (const e of wb.bgIframes.values()) {
        if (e?.mirrored) {
          anyVisible = true;
          break;
        }
      }
      if (!anyVisible) wb.bgHostEl.setAttribute("aria-hidden", "true");
    }
  }

  function findIframeMessageOrigin(sourceWin) {
    if (sourceWin) {
      for (const entry of wb.bgIframes.values()) {
        if (entry?.iframe?.contentWindow && entry.iframe.contentWindow === sourceWin) {
          const cs = wb.chatStates.get(entry.chatId);
          const hasMultiBg = Boolean(cs?.browserShared?.bgTabs?.size > 0);
          return hasMultiBg && entry.bgTabId
            ? { chatId: entry.chatId, tabId: entry.bgTabId, source: "background" }
            : { chatId: entry.chatId, source: "background" };
        }
      }
      const pane =
        typeof document !== "undefined" && typeof document.getElementById === "function"
          ? document.getElementById("workbenchPane")
          : null;
      const paneHidden = Boolean(pane?.classList?.contains?.("hidden"));

      const candidates = [];
      const seen = new Set();
      for (const [cid, slot] of wb.chatSlots.entries()) {
        if (slot?.browserPanes) {
          for (const [tid, paneEntry] of slot.browserPanes.entries()) {
            const list = paneEntry?.paneEl?.querySelectorAll?.("[data-wb-browser-iframe]") || [];
            for (const f of list) {
              if (f && !seen.has(f)) {
                seen.add(f);
                candidates.push({ iframe: f, slotChatId: cid, slot, slotEl: slot.slotEl, paneTabId: tid, paneEntry });
              }
            }
          }
        }
        const list = slot?.slotEl?.querySelectorAll?.("[data-wb-browser-iframe]") || [];
        for (const f of list) {
          if (f && !seen.has(f)) {
            seen.add(f);
            candidates.push({ iframe: f, slotChatId: cid, slot, slotEl: slot.slotEl, paneTabId: "", paneEntry: null });
          }
        }
      }
      if (pane && typeof pane.querySelectorAll === "function") {
        for (const f of pane.querySelectorAll("[data-wb-browser-iframe]")) {
          if (f && !seen.has(f)) {
            seen.add(f);
            candidates.push({ iframe: f, slotChatId: "", slot: null, slotEl: null, paneTabId: "", paneEntry: null });
          }
        }
      }

      for (const { iframe: fgIframe, slotChatId, slot, slotEl, paneTabId, paneEntry } of candidates) {
        if (fgIframe?.contentWindow && fgIframe.contentWindow === sourceWin) {
          const boundChatId =
            (typeof fgIframe.getAttribute === "function"
              ? String(fgIframe.getAttribute("data-wb-chat-id") || "").trim()
              : "") || slotChatId;
          const boundTabId =
            (typeof fgIframe.getAttribute === "function"
              ? String(fgIframe.getAttribute("data-wb-tab-id") || "").trim()
              : "") || paneTabId;
          const slotHidden = Boolean(slotEl?.classList?.contains?.("hidden"));
          const hostHidden = Boolean(paneEntry && slot?.browserPanesHostEl?.classList?.contains?.("hidden"));
          const tabPaneHidden = Boolean(paneEntry?.paneEl?.classList?.contains?.("hidden"));
          const csForIframe = boundChatId ? wb.chatStates.get(boundChatId) : null;
          const tabActive = !boundTabId || !csForIframe || csForIframe.activeTabId === boundTabId;
          if (boundChatId) {
            const isActiveMatch =
              !paneHidden &&
              !slotHidden &&
              !hostHidden &&
              !tabPaneHidden &&
              tabActive &&
              isVisibleWorkbenchForChat(boundChatId);
            const base = boundTabId
              ? { chatId: boundChatId, tabId: boundTabId, source: "foreground" }
              : { chatId: boundChatId, source: "foreground" };
            return isActiveMatch ? base : { ...base, stale: true };
          }
          if (paneHidden || slotHidden || hostHidden || tabPaneHidden || !isWorkbenchVisibleForActiveView()) {
            return boundTabId
              ? { chatId: "", tabId: boundTabId, source: "foreground", stale: true }
              : { chatId: "", source: "foreground", stale: true };
          }
          return boundTabId
            ? { chatId: wb.activeChatId, tabId: boundTabId, source: "foreground" }
            : { chatId: wb.activeChatId, source: "foreground" };
        }
      }
      // Detached/unmounted or unrecognized iframe window: never attribute to the currently active chat
      return { chatId: "", source: "foreground", stale: true };
    }
    return { chatId: wb.activeChatId, source: "foreground" };
  }

  function isHashOnlySrcChange(prevSrc, nextSrc) {
    if (!prevSrc || !nextSrc || prevSrc === nextSrc) return false;
    const prevBase = String(prevSrc).split("#")[0];
    const nextBase = String(nextSrc).split("#")[0];
    return prevBase === nextBase;
  }

  async function handleBrowserCommand(payload) {
    if (!B || !payload || !payload.cmdId || !payload.chatId || !payload.action) return;
    const { cmdId, chatId, action } = payload;
    const params = payload.params && typeof payload.params === "object" ? payload.params : {};
    const isSilent = Boolean(payload.silent || params.silent);
    const rawTarget = (String(payload.target || "").trim() || String(params.target || "").trim()).toLowerCase();
    const target = rawTarget === "foreground" ? "foreground" : "background";
    const isBackground = target !== "foreground";

    if (wb.handledCmdIds.has(cmdId)) return;
    wb.handledCmdIds.add(cmdId);
    if (wb.handledCmdIds.size > 200) {
      const oldest = wb.handledCmdIds.values().next().value;
      if (oldest) wb.handledCmdIds.delete(oldest);
    }

    const cs = getOrCreateChatState(chatId);
    const shared = cs.browserShared;
    const explicitTabId = String(payload.tabId || params.tabId || "").trim();
    const wantsNewTab = Boolean(payload.newTab === true || params.newTab === true || action === "new_tab");
    let resolvedFgTabId = explicitTabId;
    const resolveFgTargetBt = () => {
      const lookupId = resolvedFgTabId || explicitTabId;
      if (lookupId && cs.browserTabs.has(lookupId)) {
        return cs.browserTabs.get(lookupId);
      }
      return getActiveOrPendingBrowserTabState(cs);
    };
    let fgTargetBt = resolveFgTargetBt();
    const actionLabel = describeBrowserAction(action, params);
    if (!isSilent) {
      if (isBackground) {
        shared.bgBusyCount = (shared.bgBusyCount || 0) + 1;
        shared.bgBusy = true;
        shared.bgActionLabel = actionLabel;
        shared.bgUpdatedAt = Date.now();
      } else {
        shared.fgBusyCount = (shared.fgBusyCount || 0) + 1;
        shared.agentBusy = true;
        shared.agentActionLabel = actionLabel;
      }
    }

    const isViewingChat =
      B.state.activeView?.kind === "chat" && B.state.activeView.id === chatId && !B.state.splitView;
    const native = isNativeBrowser();
    const isChatAlive = () => wb.chatStates.get(chatId) === cs;
    const isFgTabAlive = (tid) => {
      if (!isChatAlive()) return false;
      if (!tid) return true;
      return Boolean(cs.browserTabs.has(tid) && cs.tabs.some((t) => t && t.id === tid && t.kind === "browser"));
    };

    let ok = true;
    let result = null;
    let error = "";

    try {
      if (!isSilent && isBackground && Array.isArray(payload.evictedTabIds) && payload.evictedTabIds.length > 0) {
        for (const eid of payload.evictedTabIds) {
          removeBackgroundTabMapping(chatId, eid, { fromServer: true });
        }
      }

      if (!isSilent && isBackground) {
        // Default background mode: NEVER open workbench, NEVER switch tabs, NEVER close servers drawer;
        // auto-sync ONLY tabs with autoSyncBg === true, leaving independent tabs untouched.
        if (explicitTabId && action !== "close_tab") {
          const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
          const canSwitchBg = action === "navigate" || action === "new_tab" || action === "switch_tab";
          const rec = upsertLocalBgTab(
            cs,
            explicitTabId,
            {
              busy: true,
              busyCount: (shared.bgTabs.get(explicitTabId)?.busyCount || 0) + 1,
              actionLabel,
            },
            { makeActive: canSwitchBg || !shared.activeBgTabId },
          );
          if (rec) {
            reconcileBackgroundWorkbenchTabs(chatId, {
              activeCommand: true,
              prevActiveBgTabId,
              allowAutoFollowSwitch: canSwitchBg,
            });
          }
        } else {
          applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand: true });
        }
      } else if (!isSilent && !isBackground && isViewingChat) {
        // Explicit foreground mode only: switch away from background mirror and bring target Browser tab into view
        const canCreateMissingFgTab = Boolean(
          action === "navigate" || action === "new_tab" || wantsNewTab || payload.bringToFront === true,
        );
        const unboundFgTabs = getBrowserTabs(cs).filter((t) => !cs.browserTabs?.get(t.id)?.boundBgTabId);
        let explicitTab = null;

        if (explicitTabId) {
          const byId = cs.tabs.find((t) => t && t.id === explicitTabId && t.kind === "browser") || null;
          if (byId) {
            if (!cs.browserTabs?.get(byId.id)?.boundBgTabId) {
              explicitTab = byId;
            } else if (canCreateMissingFgTab) {
              explicitTab = createForegroundBrowserTab(cs, {
                url: "",
                title: String(params.title || "").trim(),
                replaceLoneLauncher: false,
              }).tab;
            } else {
              explicitTab = byId;
            }
          } else if (canCreateMissingFgTab && !cs.tabs.some((t) => t && t.id === explicitTabId)) {
            explicitTab = createForegroundBrowserTab(cs, {
              tabId: explicitTabId,
              url: "",
              title: String(params.title || "").trim(),
              replaceLoneLauncher: true,
            }).tab;
          } else {
            const activeBrowser = getActiveBrowserTab(cs);
            explicitTab =
              (activeBrowser && !cs.browserTabs?.get(activeBrowser.id)?.boundBgTabId ? activeBrowser : null) ||
              unboundFgTabs[unboundFgTabs.length - 1] ||
              activeBrowser ||
              null;
          }
        } else if (wantsNewTab) {
          explicitTab = createForegroundBrowserTab(cs, {
            tabId: "",
            url: "",
            title: String(params.title || "").trim(),
            replaceLoneLauncher: true,
          }).tab;
        } else {
          const activeBrowser = getActiveBrowserTab(cs);
          if (activeBrowser && !cs.browserTabs?.get(activeBrowser.id)?.boundBgTabId) {
            explicitTab = activeBrowser;
          } else if (unboundFgTabs.length > 0) {
            explicitTab = unboundFgTabs[unboundFgTabs.length - 1];
          } else if (canCreateMissingFgTab && activeBrowser && cs.browserTabs?.get(activeBrowser.id)?.boundBgTabId) {
            explicitTab = createForegroundBrowserTab(cs, {
              tabId: "",
              url: "",
              title: String(params.title || "").trim(),
              replaceLoneLauncher: false,
            }).tab;
          } else {
            explicitTab = activeBrowser || null;
          }
        }

        fgTargetBt = explicitTab ? ensureBrowserTabState(cs, explicitTab.id) : getActiveOrPendingBrowserTabState(cs);
        if (fgTargetBt?.tabId) resolvedFgTabId = fgTargetBt.tabId;
        const wasViewingBg = isViewingBackground(fgTargetBt.view);
        setBrowserViewingBackground(chatId, false, fgTargetBt.tabId);
        const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
        const needOpen =
          !isChatWorkbenchOpen(chatId) ||
          activeTab?.kind !== "browser" ||
          (explicitTab && (activeTab.id !== explicitTab.id || !getBrowserTabPaneEntry(chatId, explicitTab.id))) ||
          fgTargetBt.serversDrawerOpen;
        if (needOpen) {
          fgTargetBt.serversDrawerOpen = false;
          if (explicitTab) {
            if (cs.activeTabId && cs.activeTabId !== explicitTab.id) {
              onLeavingActiveTab(chatId, cs, cs.activeTabId, explicitTab.id);
            }
            cs.activeTabId = explicitTab.id;
            cs.activeBrowserTabId = explicitTab.id;
            openWorkbench(chatId);
          } else {
            openWorkbenchTab(chatId, {
              kind: "browser",
              title: fgTargetBt.title || (fgTargetBt.url ? shortUrlTitle(fgTargetBt.url) : "浏览器"),
            });
          }
          fgTargetBt = resolveFgTargetBt();
          if (fgTargetBt?.tabId) resolvedFgTabId = fgTargetBt.tabId;
          await sleepMs(110);
          if (!isFgTabAlive(fgTargetBt?.tabId || "")) {
            throw new Error("目标浏览器标签页已关闭");
          }
          syncNativeBrowserBounds({ force: true });
        } else if (wasViewingBg) {
          updateBrowserToolbarInPlace(cs, chatId, { tabId: fgTargetBt.tabId, syncBounds: false });
          updateBackgroundStatusIndicatorInPlace(chatId, fgTargetBt.tabId);
          if (native) {
            syncNativeBrowserBounds({ force: true });
          } else {
            syncWebBgIframeBounds(chatId);
            if (!queryBrowserPane(chatId, fgTargetBt.tabId, "[data-wb-browser-iframe]")) {
              renderWorkbenchShell({ forceBody: true });
            }
          }
        }
        updateAgentBusyIndicatorInPlace(chatId, fgTargetBt.tabId);
      }

      if (native) {
        const execParams = { ...params };
        if (isBackground) {
          execParams.background = true;
          execParams.noCursor = true;
        }
        if (isSilent) {
          execParams.silent = true;
          execParams.noCursor = true;
        }
        if (action === "navigate") {
          const safeUrl = normalizeNavUrl(params.url);
          if (!safeUrl) throw new Error(`无效或不支持的 URL: ${params.url || ""}`);
          execParams.url = safeUrl;
        }
        const fgTabId = !isBackground ? fgTargetBt?.tabId || getActiveBrowserTab(cs)?.id || "" : "";
        const execTabId = isBackground ? explicitTabId : fgTabId;
        const prevUrl = fgTargetBt?.url || "";
        const timeoutMs = Math.max(8000, Number(params.timeoutMs || 18000) + 2500);
        result = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            wb.pendingNativeCommands.delete(cmdId);
            reject(new Error(`原生浏览器命令超时 (${action})`));
          }, timeoutMs);
          wb.pendingNativeCommands.set(cmdId, { resolve, reject, timer });
          const sent = postNative(
            {
              action: "execCommand",
              cmdId,
              chatId,
              command: action,
              params: execParams,
              target,
              ...(isSilent ? { silent: true } : {}),
              ...(execTabId ? { tabId: execTabId } : {}),
              ...(Array.isArray(payload.evictedTabIds) && payload.evictedTabIds.length
                ? { evictedTabIds: payload.evictedTabIds }
                : {}),
            },
            chatId,
          );
          if (!sent) {
            clearTimeout(timer);
            wb.pendingNativeCommands.delete(cmdId);
            reject(new Error("原生浏览器桥接不可用"));
            return;
          }
          if (!isSilent && isBackground && (action === "navigate" || action === "new_tab") && execParams.url) {
            if (explicitTabId) {
              const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
              upsertLocalBgTab(
                cs,
                explicitTabId,
                { url: execParams.url, loading: true, error: "" },
                { makeActive: true },
              );
              reconcileBackgroundWorkbenchTabs(chatId, {
                activeCommand: true,
                prevActiveBgTabId,
                allowAutoFollowSwitch: true,
              });
            } else {
              shared.bgUrl = execParams.url;
              shared.bgLoading = true;
              shared.bgError = "";
              shared.bgUpdatedAt = Date.now();
              applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand: true });
            }
          }
        });

        if (!isSilent) {
          if (isBackground && action === "close_tab") {
            const closedId = explicitTabId || shared.activeBgTabId || "";
            if (closedId && isChatAlive()) {
              removeBackgroundTabMapping(chatId, closedId, { fromServer: true });
            }
          } else if (isBackground && action === "switch_tab") {
            if (explicitTabId && isChatAlive()) {
              const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
              upsertLocalBgTab(cs, explicitTabId, result && typeof result === "object" ? result : {}, { makeActive: true });
              reconcileBackgroundWorkbenchTabs(chatId, {
                activeCommand: true,
                prevActiveBgTabId,
                allowAutoFollowSwitch: true,
              });
            }
          } else if (["navigate", "new_tab", "reload", "back", "forward"].includes(action)) {
            if (isBackground) {
              if (isChatAlive()) {
                const nextBgUrl = result?.url || execParams.url || (explicitTabId ? shared.bgTabs.get(explicitTabId)?.url : shared.bgUrl) || "";
                if (explicitTabId) {
                  const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
                  const canSwitchBg = action === "navigate" || action === "new_tab";
                  const rec = upsertLocalBgTab(
                    cs,
                    explicitTabId,
                    {
                      ...(nextBgUrl ? { url: nextBgUrl } : {}),
                      ...(typeof result?.title === "string" ? { title: result.title, allowEmptyTitle: true } : {}),
                      ...(result?.canGoBack !== undefined ? { canGoBack: Boolean(result.canGoBack) } : {}),
                      ...(result?.canGoForward !== undefined ? { canGoForward: Boolean(result.canGoForward) } : {}),
                      loading: false,
                      error: "",
                    },
                    { makeActive: canSwitchBg || !shared.activeBgTabId },
                  );
                  sendNavStateTelemetry(
                    chatId,
                    { url: rec?.url || nextBgUrl, title: rec?.title || "", loading: false },
                    { source: "background", tabId: explicitTabId },
                  );
                  reconcileBackgroundWorkbenchTabs(chatId, {
                    activeCommand: true,
                    prevActiveBgTabId,
                    allowAutoFollowSwitch: canSwitchBg,
                  });
                } else {
                  if (nextBgUrl) shared.bgUrl = nextBgUrl;
                  if (typeof result?.title === "string") shared.bgTitle = result.title;
                  if (result?.canGoBack !== undefined) shared.bgCanGoBack = Boolean(result.canGoBack);
                  if (result?.canGoForward !== undefined) shared.bgCanGoForward = Boolean(result.canGoForward);
                  shared.bgLoading = false;
                  shared.bgUpdatedAt = Date.now();
                  sendNavStateTelemetry(
                    chatId,
                    { url: shared.bgUrl, title: shared.bgTitle, loading: false },
                    { source: "background" },
                  );
                  applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand: true });
                }
              }
            } else if (isFgTabAlive(fgTabId)) {
              const targetBt = fgTabId ? cs.browserTabs.get(fgTabId) : fgTargetBt || getActiveOrPendingBrowserTabState(cs);
              if (targetBt) {
                setBrowserViewingBackground(chatId, false, targetBt.tabId);
                const nextUrl = result?.url || execParams.url || targetBt.url;
                if (nextUrl) {
                  targetBt.url = nextUrl;
                  const targetTabObj = targetBt.tabId ? cs.tabs.find((t) => t.id === targetBt.tabId) : null;
                  if (targetTabObj) targetTabObj.url = nextUrl;
                  wb.nativeCurrentUrlByChat.set(nativeUrlKey(chatId, targetBt.tabId), nextUrl);
                }
                if (typeof result?.title === "string") targetBt.title = result.title;
                targetBt.loading = false;
                sendNavStateTelemetry(
                  chatId,
                  { url: targetBt.url, title: targetBt.title, loading: false },
                  { source: "foreground", tabId: targetBt.tabId },
                );
                const stillViewingChat = isVisibleWorkbenchForChat(chatId);
                const stillOnTab = !targetBt.tabId || cs.activeTabId === targetBt.tabId;
                if (stillViewingChat && stillOnTab) {
                  if (!prevUrl && targetBt.url) {
                    targetBt.navNonce++;
                    renderWorkbenchShell({ forceBody: true });
                  } else {
                    updateBrowserToolbarInPlace(cs, chatId, { tabId: targetBt.tabId });
                  }
                  scheduleNativeBrowserBoundsSync({ force: true, defer: true });
                } else {
                  updateBrowserToolbarInPlace(cs, chatId, { tabId: targetBt.tabId, syncBounds: false });
                }
              }
            }
          } else if (isBackground && isChatAlive() && result && typeof result === "object" && typeof result.url === "string" && result.url) {
            shared.bgUrl = result.url;
            if (typeof result.title === "string") shared.bgTitle = result.title;
            shared.bgUpdatedAt = Date.now();
            applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand: true });
          }
        }
      } else {
        // Web non-native path
        if (action === "screenshot") {
          const targetBgRec = isBackground && explicitTabId ? shared.bgTabs?.get(explicitTabId) || null : null;
          const rawShotUrl = isBackground
            ? params.url || targetBgRec?.url || shared.bgUrl || fgTargetBt.url
            : params.url || fgTargetBt.url || shared.bgUrl;
          const { targetUrl, fetchUrl } = resolveSnapshotTargetUrl(getChatById(chatId), cs, rawShotUrl);
          if (!targetUrl) throw new Error("当前浏览器未打开页面，无法截图");
          const vp = !isBackground ? queryBrowserPane(chatId, fgTargetBt.tabId, "[data-wb-browser-viewport]") : null;
          const r = vp?.getBoundingClientRect?.();
          const fallbackTitle = isBackground
            ? (targetBgRec ? targetBgRec.title : shared.bgTitle) || fgTargetBt.title
            : fgTargetBt.title || shared.bgTitle;
          const snapRes = await B.api(`/api/chats/${encodeURIComponent(chatId)}/browser/snapshot`, {
            method: "POST",
            body: JSON.stringify({
              url: fetchUrl || targetUrl,
              width: Math.max(800, Math.round(r?.width || 1280)),
              height: Math.max(600, Math.round(r?.height || 800)),
              title: params.title || fallbackTitle || `页面快照 · ${shortUrlTitle(targetUrl)}`,
              linkedTestId: params.linkedTestId || "",
            }),
          });
          if (isChatAlive()) {
            if (Array.isArray(snapRes.resources)) cs.resourcesList = snapRes.resources;
            if (!isBackground) refreshOverviewIfCurrent(chatId);
          }
          result = {
            path: snapRes.resource?.path || "",
            url: snapRes.resource?.url || "",
            resourceId: snapRes.resource?.id || "",
            pageUrl: targetUrl,
            pageTitle: fallbackTitle || shortUrlTitle(targetUrl),
          };
        } else if (isBackground) {
          // Offscreen background iframe pool — works without viewing chat or touching visible workbench;
          // mirrors live over viewport with zero reload when user is viewing an autoSyncBg Browser tab.
          const bgTabKey = explicitTabId || shared.activeBgTabId || "bg-1";
          const hasExplicitMultiBg = Boolean(explicitTabId || shared.bgTabs.size > 0);
          const syncWebBgState = (patch, { makeActive = false, activeCommand = true } = {}) => {
            if (isSilent) return;
            if (hasExplicitMultiBg) {
              const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
              upsertLocalBgTab(cs, bgTabKey, patch, { makeActive });
              reconcileBackgroundWorkbenchTabs(chatId, {
                activeCommand,
                prevActiveBgTabId,
                allowAutoFollowSwitch: Boolean(makeActive && activeCommand),
              });
            } else {
              if (patch.url !== undefined) shared.bgUrl = patch.url;
              if (patch.title !== undefined) shared.bgTitle = patch.title;
              if (patch.loading !== undefined) shared.bgLoading = Boolean(patch.loading);
              if (patch.error !== undefined) shared.bgError = patch.error;
              shared.bgUpdatedAt = Date.now();
              applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand });
            }
          };

          if (action === "close_tab") {
            const closeId = explicitTabId || shared.activeBgTabId || "bg-1";
            removeBackgroundTabMapping(chatId, closeId, { fromServer: true });
            result = { closed: true, closedTabId: closeId, activeBackgroundTabId: shared.activeBgTabId || "" };
          } else if (action === "switch_tab") {
            const switchId = explicitTabId || String(params.tabId || "").trim();
            if (!switchId) throw new Error("switch_tab 缺少 tabId");
            const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
            const rec = upsertLocalBgTab(cs, switchId, {}, { makeActive: true });
            reconcileBackgroundWorkbenchTabs(chatId, {
              activeCommand: true,
              prevActiveBgTabId,
              allowAutoFollowSwitch: true,
            });
            syncWebBgIframeBounds(chatId);
            result = { tabId: switchId, url: rec?.url || "", title: rec?.title || "" };
          } else if (action === "new_tab" && !params.url) {
            getOrCreateBgIframe(chatId, bgTabKey);
            const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
            upsertLocalBgTab(cs, bgTabKey, { url: "", title: "", loading: false, error: "" }, { makeActive: true });
            reconcileBackgroundWorkbenchTabs(chatId, {
              activeCommand: true,
              prevActiveBgTabId,
              allowAutoFollowSwitch: true,
            });
            result = { tabId: bgTabKey, url: "", title: "", loading: false };
          } else if (action === "navigate" || (action === "new_tab" && params.url)) {
            const safeUrl = normalizeNavUrl(params.url);
            if (!safeUrl) throw new Error(`无效或不支持的 URL: ${params.url || ""}`);
            if (!cs.resourcesLoaded && !getChatPreviewServers(getChatById(chatId), cs).length) {
              await loadResourcesAndServers(chatId, { silent: true });
            }
            if (!isChatAlive()) {
              result = { url: safeUrl, title: "", loading: false };
            } else {
              const servers = getChatPreviewServers(getChatById(chatId), cs);
              const iframeInfo = buildIframeSrcForUrl(safeUrl, servers);
              const entry = getOrCreateBgIframe(chatId, bgTabKey);
              const prevSrc = entry.src;

              entry.url = safeUrl;
              entry.src = iframeInfo.src;
              entry.proxied = Boolean(iframeInfo.proxied);
              entry.serverId = iframeInfo.server?.id || "";
              syncWebBgState({ url: safeUrl, loading: true, error: "" }, { makeActive: true, activeCommand: true });

              if (isHashOnlySrcChange(prevSrc, iframeInfo.src)) {
                entry.iframe.src = iframeInfo.src;
                await sleepMs(80);
              } else {
                const loadP = waitForIframeLoad(entry.iframe, Number(params.timeoutMs || 10000));
                if (prevSrc && prevSrc === iframeInfo.src && String(iframeInfo.src).includes("#")) {
                  try {
                    entry.iframe.contentWindow?.location?.reload();
                  } catch {
                    entry.iframe.src = iframeInfo.src;
                  }
                } else {
                  entry.iframe.src = iframeInfo.src;
                }
                await loadP;
              }
              if (params.waitMs > 0) await sleepMs(Math.min(5000, Number(params.waitMs)));
              const finalUrl = extractProxiedUrlFromIframe(entry.iframe) || safeUrl;
              entry.url = finalUrl;
              let title = (hasExplicitMultiBg ? shared.bgTabs.get(bgTabKey)?.title : shared.bgTitle) || shortUrlTitle(finalUrl);
              try {
                if (entry.iframe.contentDocument?.title) title = entry.iframe.contentDocument.title;
              } catch {}
              if (isChatAlive()) {
                syncWebBgState({ url: finalUrl, title, loading: false, allowEmptyTitle: true }, { makeActive: true, activeCommand: true });
                sendNavStateTelemetry(
                  chatId,
                  { url: finalUrl, title, loading: false },
                  { source: "background", ...(hasExplicitMultiBg ? { tabId: bgTabKey } : {}) },
                );
              }
              result = { url: finalUrl, title, loading: false, ...(hasExplicitMultiBg ? { tabId: bgTabKey } : {}) };
            }
          } else if (action === "reload" || action === "back" || action === "forward") {
            const entry = getBgIframeEntry(chatId, explicitTabId || "");
            const iframe = entry?.iframe;
            if (!iframe || !entry?.src) throw new Error("后台浏览器未打开任何页面");
            const loadP = waitForIframeLoad(iframe, 8000);
            try {
              if (action === "back") iframe.contentWindow?.history?.back();
              else if (action === "forward") iframe.contentWindow?.history?.forward();
              else if (typeof iframe.contentWindow?.location?.reload === "function") iframe.contentWindow.location.reload();
              else iframe.src = iframe.src;
            } catch {
              if (action === "reload") iframe.src = iframe.src;
            }
            await Promise.race([loadP, sleepMs(1500)]);
            const curUrl =
              extractProxiedUrlFromIframe(iframe) ||
              entry.url ||
              (hasExplicitMultiBg ? shared.bgTabs.get(entry.bgTabId)?.url || "" : shared.bgUrl);
            entry.url = curUrl;
            let title = (hasExplicitMultiBg ? shared.bgTabs.get(entry.bgTabId)?.title : shared.bgTitle) || shortUrlTitle(curUrl);
            try {
              if (iframe.contentDocument?.title) title = iframe.contentDocument.title;
            } catch {}
            if (isChatAlive()) {
              syncWebBgState({ url: curUrl, title, loading: false }, { makeActive: false, activeCommand: true });
              sendNavStateTelemetry(
                chatId,
                { url: curUrl, title, loading: false },
                { source: "background", ...(hasExplicitMultiBg ? { tabId: entry.bgTabId } : {}) },
              );
            }
            result = { url: curUrl, title, ...(hasExplicitMultiBg ? { tabId: entry.bgTabId } : {}) };
          } else {
            const entry = getBgIframeEntry(chatId, explicitTabId || "");
            const iframe = entry?.iframe;
            if (!iframe?.contentWindow || !entry?.src) {
              throw new Error("后台浏览器未打开页面，请先执行 navigate 打开目标页面");
            }
            const srcAttr = String(iframe.getAttribute("src") || entry.src || "");
            if (!isProxiedBrowserSrc(srcAttr)) {
              throw new Error(
                "当前后台页面未通过同源代理加载，Web 模式下无法跨源操作 DOM（请在 macOS 原生客户端 AgentWorkbench.app 中操作，或通过同源代理重新加载页面）",
              );
            }
            const cmdParams = { ...params, background: true, noCursor: true, ...(isSilent ? { silent: true } : {}) };
            const timeoutMs = Math.max(5000, Number(params.timeoutMs || 15000));
            result = await new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                wb.pendingIframeCommands.delete(cmdId);
                reject(new Error(`后台 Iframe 浏览器命令超时 (${action})`));
              }, timeoutMs);
              wb.pendingIframeCommands.set(cmdId, { resolve, reject, timer });
              iframe.contentWindow.postMessage(
                { type: "workbench-browser-cmd", cmdId, action, params: cmdParams },
                window.location.origin,
              );
            });
            if (!isSilent && isChatAlive() && result && typeof result === "object" && typeof result.url === "string" && result.url) {
              const decodedResultUrl = decodeBrowserProxyUrl(result.url) || result.url;
              entry.url = decodedResultUrl;
              syncWebBgState(
                {
                  url: decodedResultUrl,
                  ...(typeof result.title === "string" ? { title: result.title } : {}),
                },
                { makeActive: false, activeCommand: true },
              );
            }
          }
        } else {
          // Explicit foreground Web iframe path
          if (!isSilent && !isViewingChat) {
            throw new Error("Web 前景浏览器模式下请先切换到目标协作对话，或使用默认后台模式");
          }
          const fgTabId = fgTargetBt?.tabId || resolvedFgTabId || getActiveBrowserTab(cs)?.id || "";
          if (fgTabId) resolvedFgTabId = fgTabId;
          if (!isSilent) {
            setBrowserViewingBackground(chatId, false, fgTabId);
          }
          if (action === "new_tab" && !params.url) {
            if (isFgTabAlive(fgTabId)) {
              const liveBt = fgTabId ? cs.browserTabs.get(fgTabId) : fgTargetBt;
              if (liveBt) {
                liveBt.error = "";
                liveBt.serversDrawerOpen = false;
              }
              syncWebBgIframeBounds(chatId);
              renderWorkbenchShell({ forceBody: false });
            }
            result = { url: "", title: "", loading: false, ...(fgTabId ? { tabId: fgTabId } : {}) };
          } else if (action === "navigate" || (action === "new_tab" && params.url)) {
            const safeUrl = normalizeNavUrl(params.url);
            if (!safeUrl) throw new Error(`无效或不支持的 URL: ${params.url || ""}`);
            if (!cs.resourcesLoaded && !getChatPreviewServers(getChatById(chatId), cs).length) {
              await loadResourcesAndServers(chatId);
            }
            if (!isFgTabAlive(fgTabId)) {
              result = { url: safeUrl, title: "", loading: false, ...(fgTabId ? { tabId: fgTabId } : {}) };
            } else {
              const liveBt = fgTabId ? cs.browserTabs.get(fgTabId) : fgTargetBt;
              liveBt.url = safeUrl;
              liveBt.error = "";
              liveBt.serversDrawerOpen = false;
              liveBt.navNonce++;
              const targetTabObj = fgTabId ? cs.tabs.find((t) => t.id === fgTabId) : null;
              if (targetTabObj) targetTabObj.url = safeUrl;
              syncWebBgIframeBounds(chatId);
              renderWorkbenchShell({ forceBody: true });
              const iframe = queryBrowserPane(chatId, fgTabId, "[data-wb-browser-iframe]");
              if (iframe) {
                await waitForIframeLoad(iframe, Number(params.timeoutMs || 10000));
              }
              if (params.waitMs > 0) await sleepMs(Math.min(5000, Number(params.waitMs)));
              const finalUrl = extractProxiedUrlFromIframe(iframe) || safeUrl;
              let title = liveBt.title || shortUrlTitle(finalUrl);
              try {
                if (iframe?.contentDocument?.title) title = iframe.contentDocument.title;
              } catch {}
              if (isFgTabAlive(fgTabId)) {
                liveBt.url = finalUrl;
                if (targetTabObj) targetTabObj.url = finalUrl;
                liveBt.title = title;
                liveBt.loading = false;
                updateBrowserToolbarInPlace(cs, chatId, { tabId: fgTabId, syncBounds: false });
                sendNavStateTelemetry(
                  chatId,
                  { url: finalUrl, title, loading: false },
                  { source: "foreground", tabId: fgTabId },
                );
              }
              result = { url: finalUrl, title, loading: false, ...(fgTabId ? { tabId: fgTabId } : {}) };
            }
          } else if (action === "reload" || action === "back" || action === "forward") {
            const iframe = queryBrowserPane(chatId, fgTabId, "[data-wb-browser-iframe]");
            if (!iframe) throw new Error("当前浏览器未打开任何页面");
            const loadP = waitForIframeLoad(iframe, 8000);
            try {
              if (action === "back") iframe.contentWindow?.history?.back();
              else if (action === "forward") iframe.contentWindow?.history?.forward();
              else if (typeof iframe.contentWindow?.location?.reload === "function") iframe.contentWindow.location.reload();
              else iframe.src = iframe.src;
            } catch {
              if (action === "reload") iframe.src = iframe.src;
            }
            await Promise.race([loadP, sleepMs(1500)]);
            const liveBt = isFgTabAlive(fgTabId) ? (fgTabId ? cs.browserTabs.get(fgTabId) : fgTargetBt) : null;
            const curUrl = extractProxiedUrlFromIframe(iframe) || liveBt?.url || fgTargetBt.url;
            let curTitle = liveBt?.title || fgTargetBt.title;
            try {
              if (iframe.contentDocument?.title) curTitle = iframe.contentDocument.title;
            } catch {}
            if (liveBt) {
              liveBt.url = curUrl;
              liveBt.title = curTitle;
              const targetTabObj = fgTabId ? cs.tabs.find((t) => t.id === fgTabId) : null;
              if (targetTabObj && curUrl) targetTabObj.url = curUrl;
              updateBrowserToolbarInPlace(cs, chatId, { tabId: fgTabId, syncBounds: false });
            }
            result = { url: curUrl, title: curTitle, ...(fgTabId ? { tabId: fgTabId } : {}) };
          } else {
            const iframe = queryBrowserPane(chatId, fgTabId, "[data-wb-browser-iframe]");
            if (!iframe?.contentWindow) throw new Error("当前浏览器未打开页面");
            const srcAttr = String(iframe.getAttribute("src") || "");
            if (!isProxiedBrowserSrc(srcAttr)) {
              throw new Error(
                "当前页面未通过同源代理加载，Web 模式下无法跨源操作 DOM（请在 macOS 原生客户端 AgentWorkbench.app 中操作，或通过同源代理重新加载页面）",
              );
            }
            const timeoutMs = Math.max(5000, Number(params.timeoutMs || 15000));
            const fgCmdParams = isSilent ? { ...params, silent: true, noCursor: true } : params;
            result = await new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                wb.pendingIframeCommands.delete(cmdId);
                reject(new Error(`Iframe 浏览器命令超时 (${action})`));
              }, timeoutMs);
              wb.pendingIframeCommands.set(cmdId, { resolve, reject, timer });
              iframe.contentWindow.postMessage(
                { type: "workbench-browser-cmd", cmdId, action, params: fgCmdParams },
                window.location.origin,
              );
            });
            if (!isSilent && isFgTabAlive(fgTabId) && result && typeof result === "object" && typeof result.url === "string" && result.url) {
              const decodedResultUrl = decodeBrowserProxyUrl(result.url) || result.url;
              const liveBt = fgTabId ? cs.browserTabs.get(fgTabId) : fgTargetBt;
              if (liveBt) {
                liveBt.url = decodedResultUrl;
                if (typeof result.title === "string" && result.title) liveBt.title = result.title;
                const targetTabObj = fgTabId ? cs.tabs.find((t) => t.id === fgTabId) : null;
                if (targetTabObj) targetTabObj.url = decodedResultUrl;
                updateBrowserToolbarInPlace(cs, chatId, { tabId: fgTabId, syncBounds: false });
              }
            }
            if (fgTabId && result && typeof result === "object" && !result.tabId) {
              result = { ...result, tabId: fgTabId };
            }
          }
        }
      }
    } catch (err) {
      ok = false;
      error = err?.message || String(err);
    } finally {
      if (!isSilent) {
        if (isBackground) {
          shared.bgBusyCount = Math.max(0, (shared.bgBusyCount || 1) - 1);
          shared.bgBusy = shared.bgBusyCount > 0;
          if (!shared.bgBusy) shared.bgActionLabel = "";
          if (explicitTabId && shared.bgTabs?.has(explicitTabId)) {
            const rec = shared.bgTabs.get(explicitTabId);
            rec.busyCount = Math.max(0, (rec.busyCount || 1) - 1);
            rec.busy = rec.busyCount > 0;
            if (!rec.busy) rec.actionLabel = "";
            if (isChatAlive() && getChatSlot(chatId)) renderTabBar(chatId);
          }
          if (isChatAlive()) updateBackgroundStatusIndicatorInPlace(chatId);
        } else {
          shared.fgBusyCount = Math.max(0, (shared.fgBusyCount || 1) - 1);
          shared.agentBusy = shared.fgBusyCount > 0;
          if (!shared.agentBusy) shared.agentActionLabel = "";
          if (isChatAlive()) updateAgentBusyIndicatorInPlace(chatId);
        }
      }
      try {
        const reportedTabId = isBackground ? explicitTabId : resolvedFgTabId || fgTargetBt?.tabId || explicitTabId;
        await B.api(`/api/chats/${encodeURIComponent(chatId)}/browser/command-result`, {
          method: "POST",
          body: JSON.stringify({
            cmdId,
            ok,
            result,
            error,
            target,
            ...(reportedTabId ? { tabId: reportedTabId } : {}),
          }),
        });
      } catch {}
    }
  }

  function isNodeInsideElement(container, node) {
    if (!container || !node) return false;
    if (container === node) return true;
    if (typeof container.contains === "function") {
      try {
        return Boolean(container.contains(node));
      } catch {}
    }
    let cur = node;
    while (cur) {
      if (cur === container) return true;
      cur = cur.parentNode || cur.parentElement || null;
    }
    return false;
  }

  function isBrowserTabPaneEmptyStage(chatId, tabId = "") {
    const slot = getChatSlot(chatId);
    const tid = String(tabId || "").trim();
    const paneEntry = tid ? slot?.browserPanes?.get(tid) || null : null;
    const viewport = queryBrowserPane(chatId, tid, "[data-wb-browser-viewport]");
    return Boolean(
      !viewport ||
      viewport.getAttribute?.("data-wb-viewport-mode") === "empty" ||
      viewport.querySelector?.("[data-wb-browser-empty]") ||
      paneEntry?.viewportMode === "empty" ||
      (!paneEntry && slot?.lastBrowserViewportMode === "empty"),
    );
  }

  function rollbackOptimisticForegroundStart(entry) {
    if (!entry || !entry.optimisticApplied) return;
    const cs = wb.chatStates.get(entry.chatId);
    if (!cs) return;
    const startTabId = String(entry.startTabId || "").trim();
    const startBt = startTabId
      ? cs.browserTabs.has(startTabId)
        ? cs.browserTabs.get(startTabId)
        : null
      : cs.pendingBrowserTab;
    if (!startBt) return;

    if (entry.optimisticUrl && startBt.url === entry.optimisticUrl) {
      startBt.url = entry.prevUrl || "";
      const startTabObj = startTabId
        ? cs.tabs.find((t) => t && t.id === startTabId && t.kind === "browser") || null
        : null;
      if (startTabObj) startTabObj.url = entry.prevTabUrl || "";
      const navKey = nativeUrlKey(entry.chatId, startBt.tabId);
      if (entry.hadNativeUrl) {
        wb.nativeCurrentUrlByChat.set(navKey, entry.prevNativeUrl);
      } else {
        wb.nativeCurrentUrlByChat.delete(navKey);
      }
    }
    if (entry.optimisticLoading) {
      startBt.loading = Boolean(entry.prevLoading);
    }
    updateBrowserToolbarInPlace(cs, entry.chatId, { tabId: startBt.tabId, syncBounds: false });
  }

  function releaseTrackedNativeCmd(cmdId, { rollbackOptimistic = false, refreshUi = true } = {}) {
    const id = String(cmdId || "").trim();
    if (!id) return null;
    const entry = wb.activeNativeCmds.get(id);
    if (!entry) return null;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    wb.activeNativeCmds.delete(id);

    const cs = wb.chatStates.get(entry.chatId);
    if (cs) {
      const shared = cs.browserShared;
      if (entry.target === "foreground") {
        shared.fgBusyCount = Math.max(0, (shared.fgBusyCount || 1) - 1);
        shared.agentBusy = shared.fgBusyCount > 0;
        if (!shared.agentBusy) shared.agentActionLabel = "";
        if (rollbackOptimistic) {
          rollbackOptimisticForegroundStart(entry);
        }
        if (refreshUi) {
          updateAgentBusyIndicatorInPlace(entry.chatId, entry.startTabId || entry.tabId || "");
        }
      } else {
        shared.bgBusyCount = Math.max(0, (shared.bgBusyCount || 1) - 1);
        shared.bgBusy = shared.bgBusyCount > 0;
        if (!shared.bgBusy) {
          shared.bgActionLabel = "";
          if (entry.setBgLoading) shared.bgLoading = false;
        }
        if (entry.tabId && shared.bgTabs?.has(entry.tabId)) {
          const rec = shared.bgTabs.get(entry.tabId);
          rec.busyCount = Math.max(0, (rec.busyCount || 1) - 1);
          rec.busy = rec.busyCount > 0;
          if (!rec.busy) {
            rec.actionLabel = "";
            if (entry.setBgLoading) rec.loading = false;
          }
          syncSharedBgMirror(cs);
          if (refreshUi && getChatSlot(entry.chatId)) renderTabBar(entry.chatId);
        }
        if (refreshUi) {
          updateBackgroundStatusIndicatorInPlace(entry.chatId);
        }
      }
    }
    return entry;
  }

  function trackNativeCmd(cmdId, meta) {
    const id = String(cmdId || "").trim();
    if (!id || wb.activeNativeCmds.has(id)) return false;
    const timeoutMs = Math.max(50, Number(wb.nativeActivityTimeoutMs) || NATIVE_ACTIVITY_STALE_TIMEOUT_MS);
    const entry = {
      ...meta,
      startedAt: Date.now(),
      timer: null,
    };
    entry.timer = setTimeout(() => {
      releaseTrackedNativeCmd(id, { rollbackOptimistic: true, refreshUi: true });
    }, timeoutMs);
    entry.timer?.unref?.();
    wb.activeNativeCmds.set(id, entry);
    return true;
  }

  function reconcileNativeBrowserActivity(opts = {}) {
    const reason = String(opts?.reason || "").trim();
    if (reason === "sse_reconnect" || reason === "reconnect_status") {
      const targetCids = new Set();
      const activeCid = getCurrentActiveChatId();
      if (activeCid) targetCids.add(activeCid);
      for (const cid of wb.chatStates.keys()) {
        if (cid) targetCids.add(cid);
      }
      for (const cid of targetCids) {
        void hydrateBackgroundTabsIfNeeded(cid, { force: true });
      }
    }
    const statusObj = opts?.status && typeof opts.status === "object" ? opts.status : null;
    const rawPending =
      opts?.pendingBrowserCommands !== undefined
        ? opts.pendingBrowserCommands
        : statusObj?.workbenchActivity?.pendingBrowserCommands;
    const hasPendingCount =
      rawPending !== undefined && rawPending !== null && rawPending !== "" && Number.isFinite(Number(rawPending));
    const pendingCount = hasPendingCount ? Number(rawPending) : null;

    const shouldClear =
      opts?.force === true ||
      (hasPendingCount && pendingCount === 0) ||
      (reason === "sse_reconnect" && !hasPendingCount);
    if (!shouldClear) return 0;

    const beforeTs =
      opts?.beforeTs !== undefined && opts?.beforeTs !== null && Number.isFinite(Number(opts.beforeTs))
        ? Number(opts.beforeTs)
        : null;

    let cleared = 0;
    for (const [cmdId, entry] of [...wb.activeNativeCmds.entries()]) {
      if (beforeTs !== null && Number(entry?.startedAt || 0) > beforeTs) continue;
      if (releaseTrackedNativeCmd(cmdId, { rollbackOptimistic: true, refreshUi: true })) {
        cleared++;
      }
    }
    return cleared;
  }

  function parseComparableUrlParts(rawUrl) {
    const href = normalizeNavUrl(rawUrl);
    if (!href) return null;
    try {
      const u = new URL(href);
      const cleanPath = (u.pathname || "/").replace(/\/+$/, "") || "/";
      return {
        href,
        originPath: `${u.origin}${cleanPath}`,
        hostname: u.hostname.toLowerCase(),
      };
    } catch {
      return null;
    }
  }

  function findBestForegroundBrowserTabForUrl(cs, rawUrl) {
    if (!cs) return null;
    const target = parseComparableUrlParts(rawUrl);
    if (!target) return null;
    const browserTabs = getBrowserTabs(cs);
    if (!browserTabs.length) return null;

    let bestTab = null;
    let bestScore = -1;
    let bestOrder = -1;

    for (let i = 0; i < browserTabs.length; i++) {
      const t = browserTabs[i];
      const bt = cs.browserTabs?.get(t.id) || null;
      const isBgMapped = Boolean(bt?.boundBgTabId);
      const fgRawUrl = bt?.url || (!isBgMapped ? t.url : "");
      const fgParts = parseComparableUrlParts(fgRawUrl);
      if (!fgParts) continue;

      let tier = 0;
      if (fgParts.href === target.href) {
        tier = isBgMapped ? 3 : 4;
      } else if (!isBgMapped && fgParts.originPath === target.originPath) {
        tier = 2;
      } else if (!isBgMapped && fgParts.hostname === target.hostname) {
        tier = 1;
      }
      if (tier <= 0) continue;

      const bonus = t.id === cs.activeTabId ? 2 : t.id === cs.activeBrowserTabId ? 1 : 0;
      const score = tier * 10 + bonus;
      if (score > bestScore || (score === bestScore && i > bestOrder)) {
        bestScore = score;
        bestOrder = i;
        bestTab = t;
      }
    }
    return bestTab;
  }

  function createForegroundBrowserTab(cs, { tabId = "", url = "", title = "", replaceLoneLauncher = false } = {}) {
    const cleanId = String(tabId || "").trim();
    const canUseExplicitId = Boolean(cleanId && !cs.tabs.some((t) => t && t.id === cleanId));
    const nextId = canUseExplicitId ? cleanId : `tab-${wb.tabSeq++}`;
    const normUrl = url ? normalizeNavUrl(url) || url : "";
    const cleanTitle = String(title || "").trim();
    const newTab = {
      id: nextId,
      kind: "browser",
      title: normalizeStandardTabTitle("browser", cleanTitle || (normUrl ? shortUrlTitle(normUrl) : "浏览器")),
      path: "",
      resourceId: "",
      url: normUrl || "",
    };
    const bt = ensureBrowserTabState(cs, newTab.id, {
      url: normUrl || "",
      title: cleanTitle || "",
      boundBgTabId: "",
      autoSyncBg: false,
      viewingBackground: false,
      bgFollowDetached: false,
      bgManualPause: false,
      serversDrawerOpen: false,
    });
    if (replaceLoneLauncher && cs.tabs.length === 1 && cs.tabs[0]?.kind === "launcher") {
      cs.tabs.splice(0, 1, newTab);
    } else {
      cs.tabs.push(newTab);
    }
    clearForegroundTabClosed(cs, newTab.id);
    return { tab: newTab, bt };
  }

  function rekeyCreatedForegroundTab(chatId, cs, oldTabId, newTabId) {
    const oldId = String(oldTabId || "").trim();
    const nextId = String(newTabId || "").trim();
    if (!cs || !oldId || !nextId || oldId === nextId) return null;
    if (cs.tabs.some((t) => t && t.id === nextId)) return null;
    const tab = cs.tabs.find((t) => t && t.id === oldId && t.kind === "browser");
    const bt = cs.browserTabs?.get(oldId) || null;
    if (!tab || !bt) return null;

    tab.id = nextId;
    bt.tabId = nextId;
    cs.browserTabs.delete(oldId);
    cs.browserTabs.set(nextId, bt);
    clearForegroundTabClosed(cs, nextId);

    const oldNavKey = nativeUrlKey(chatId, oldId);
    if (wb.nativeCurrentUrlByChat.has(oldNavKey)) {
      const prevUrl = wb.nativeCurrentUrlByChat.get(oldNavKey);
      wb.nativeCurrentUrlByChat.delete(oldNavKey);
      wb.nativeCurrentUrlByChat.set(nativeUrlKey(chatId, nextId), prevUrl);
    }
    if (cs.activeTabId === oldId) cs.activeTabId = nextId;
    if (cs.activeBrowserTabId === oldId) cs.activeBrowserTabId = nextId;

    const slot = getChatSlot(chatId);
    if (slot) {
      destroyBrowserTabPane(slot, oldId);
    }
    if (isNativeBrowser()) {
      postNative({ action: "closeBrowserTab", tabId: oldId }, chatId);
    }
    return { tab, bt };
  }

  function discardCreatedForegroundPlaceholderTab(chatId, cs, placeholderTabId) {
    const tid = String(placeholderTabId || "").trim();
    if (!cs || !tid) return false;
    const idx = cs.tabs.findIndex((t) => t && t.id === tid && t.kind === "browser");
    if (idx < 0) return false;
    cs.tabs.splice(idx, 1);
    cs.browserTabs?.delete(tid);
    wb.nativeCurrentUrlByChat.delete(nativeUrlKey(chatId, tid));
    const slot = getChatSlot(chatId);
    if (slot) {
      destroyBrowserTabPane(slot, tid);
    }
    if (isNativeBrowser()) {
      postNative({ action: "closeBrowserTab", tabId: tid }, chatId);
    }
    if (cs.activeTabId === tid) {
      cs.activeTabId = cs.tabs[0]?.id || "";
    }
    if (cs.activeBrowserTabId === tid) {
      const rem = getBrowserTabs(cs);
      cs.activeBrowserTabId = rem.length ? rem[rem.length - 1].id : "";
    }
    return true;
  }

  function onNativeBrowserActivityEvent(payload) {
    if (!payload || typeof payload !== "object") return;
    if (payload.silent) return;
    const chatId = String(payload.chatId || "").trim();
    const phase = String(payload.phase || "").trim().toLowerCase();
    if (!chatId || (phase !== "start" && phase !== "end")) return;

    const cmdId = String(payload.cmdId || "").trim();
    const action = String(payload.action || "").trim();
    const explicitTabId = String(payload.tabId || "").trim();
    const payloadUrl = typeof payload.url === "string" ? payload.url.trim() : "";

    let cs = wb.chatStates.get(chatId) || null;
    if (!cs) {
      if (phase === "start") {
        cs = getOrCreateChatState(chatId);
      } else {
        if (payload.ok === false || (!payloadUrl && payload.bringToFront !== true) || (B && !getChatById(chatId))) {
          if (cmdId) releaseTrackedNativeCmd(cmdId, { rollbackOptimistic: false, refreshUi: false });
          return;
        }
        cs = getOrCreateChatState(chatId);
      }
    }

    const tracked = cmdId ? wb.activeNativeCmds.get(cmdId) : null;
    const rawTarget = String(payload.target || tracked?.target || "").trim().toLowerCase();
    const target = rawTarget === "foreground" ? "foreground" : "background";
    const shared = cs.browserShared;
    const evictedFgTabIds = Array.isArray(payload.evictedForegroundTabIds) ? payload.evictedForegroundTabIds : null;
    const syncPayloadForegroundTabsIfPresent = ({ includeForegroundClosed = false, includeSnapshot = true } = {}) => {
      const closedFgId =
        includeForegroundClosed && payload.ok !== false
          ? String(payload.closedTabId || (action === "close_tab" ? explicitTabId : "")).trim()
          : "";
      const hasEvictedFg = Boolean(evictedFgTabIds && evictedFgTabIds.length > 0);
      const hasFgSnapshot = Boolean(
        includeSnapshot &&
          payload.ok !== false &&
          Array.isArray(payload.foregroundTabs) &&
          payload.foregroundTabs.length > 0,
      );
      if (!closedFgId && !hasEvictedFg && !hasFgSnapshot) return;
      applyServerForegroundTabsSnapshot(chatId, {
        foregroundTabs: hasFgSnapshot ? payload.foregroundTabs : null,
        activeForegroundTabId: String(payload.activeForegroundTabId || "").trim(),
        foregroundNavState: hasFgSnapshot ? payload.foregroundNavState || null : null,
        evictedForegroundTabIds: hasEvictedFg ? evictedFgTabIds : null,
        closedTabId: closedFgId,
        fromHydrate: false,
        alignActiveTab: false,
      });
    };

    if (target === "background") {
      const prevBgUrl = shared.bgUrl || "";
      const hasMultiBgPayload = Boolean(
        explicitTabId ||
          payload.activeBackgroundTabId ||
          (Array.isArray(payload.backgroundTabs) && payload.backgroundTabs.length > 0) ||
          (Array.isArray(payload.evictedTabIds) && payload.evictedTabIds.length > 0) ||
          payload.closedTabId,
      );

      if (phase === "start") {
        const isNavAction =
          action === "navigate" || action === "new_tab" || action === "reload" || action === "back" || action === "forward";
        const shouldIncrement = cmdId
          ? trackNativeCmd(cmdId, {
              chatId,
              target: "background",
              tabId: explicitTabId,
              action,
              setBgLoading: isNavAction,
            })
          : true;
        if (shouldIncrement) {
          shared.bgBusyCount = (shared.bgBusyCount || 0) + 1;
        }
        shared.bgBusy = true;
        const actionLabel = describeBrowserAction(action, payloadUrl ? { url: payloadUrl } : {});
        shared.bgActionLabel = actionLabel;
        if (payloadUrl) {
          shared.bgUrl = payloadUrl;
        }
        if (isNavAction) {
          shared.bgLoading = true;
          shared.bgError = "";
        }
        shared.bgUpdatedAt = Date.now();

        if (hasMultiBgPayload) {
          const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
          const canSwitchBg = action === "navigate" || action === "new_tab" || action === "switch_tab";
          if (explicitTabId && action !== "close_tab") {
            const curRec = shared.bgTabs.get(explicitTabId);
            upsertLocalBgTab(
              cs,
              explicitTabId,
              {
                ...(payloadUrl ? { url: payloadUrl } : {}),
                ...(isNavAction ? { loading: true, error: "" } : {}),
                busy: true,
                busyCount: shouldIncrement ? (curRec?.busyCount || 0) + 1 : curRec?.busyCount || 1,
                actionLabel,
              },
              { makeActive: canSwitchBg || !shared.activeBgTabId },
            );
          }
          applyServerBackgroundTabsSnapshot(chatId, {
            backgroundTabs: payload.backgroundTabs,
            activeBackgroundTabId: payload.activeBackgroundTabId || (canSwitchBg ? explicitTabId : ""),
            evictedTabIds: payload.evictedTabIds,
            closedTabId: payload.closedTabId,
            activeCommand: true,
            prevActiveBgTabId,
            allowAutoFollowSwitch: canSwitchBg,
          });
          syncPayloadForegroundTabsIfPresent({ includeForegroundClosed: false, includeSnapshot: false });
          return;
        }
        applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand: true });
        syncPayloadForegroundTabsIfPresent({ includeForegroundClosed: false, includeSnapshot: false });
        return;
      }

      if (cmdId) {
        const released = releaseTrackedNativeCmd(cmdId, {
          rollbackOptimistic: Boolean(tracked?.target === "foreground"),
          refreshUi: false,
        });
        if (released?.target === "foreground") {
          updateAgentBusyIndicatorInPlace(chatId, released.startTabId || released.tabId || "");
        }
      } else if ((shared.bgBusyCount || 0) > 0) {
        shared.bgBusyCount = Math.max(0, (shared.bgBusyCount || 1) - 1);
        shared.bgBusy = shared.bgBusyCount > 0;
        if (!shared.bgBusy) shared.bgActionLabel = "";
      }

      if (hasMultiBgPayload) {
        const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
        const canSwitchBg = payload.ok !== false && (action === "navigate" || action === "new_tab" || action === "switch_tab");
        const closedId = String(payload.closedTabId || (action === "close_tab" && payload.ok !== false ? explicitTabId : "")).trim();
        if (explicitTabId && explicitTabId !== closedId) {
          const prevRec = shared.bgTabs.get(explicitTabId);
          const urlChanged = Boolean(payloadUrl && payloadUrl !== (prevRec?.url || ""));
          upsertLocalBgTab(
            cs,
            explicitTabId,
            {
              ...(payloadUrl ? { url: payloadUrl } : {}),
              ...(typeof payload.title === "string" && (payload.title || (payload.ok !== false && urlChanged))
                ? { title: payload.title, allowEmptyTitle: true }
                : {}),
              loading: payload.loading !== undefined ? Boolean(payload.loading) : false,
              error: payload.ok === false ? String(payload.error || prevRec?.error || "") : "",
            },
            { makeActive: Boolean(payload.activeBackgroundTabId === explicitTabId) },
          );
        }
        applyServerBackgroundTabsSnapshot(chatId, {
          backgroundTabs: payload.backgroundTabs,
          activeBackgroundTabId: payload.activeBackgroundTabId || "",
          evictedTabIds: payload.evictedTabIds,
          closedTabId: closedId,
          activeCommand: payload.ok !== false && Boolean(payloadUrl),
          prevActiveBgTabId,
          allowAutoFollowSwitch: canSwitchBg,
        });
        syncPayloadForegroundTabsIfPresent({ includeForegroundClosed: false, includeSnapshot: true });
        return;
      }

      const urlChanged = Boolean(payloadUrl && payloadUrl !== prevBgUrl);
      if (payloadUrl) shared.bgUrl = payloadUrl;
      if (typeof payload.title === "string" && (payload.title || (payload.ok !== false && urlChanged))) {
        shared.bgTitle = payload.title;
      }
      shared.bgLoading = payload.loading !== undefined ? Boolean(payload.loading) : false;
      if (payload.ok === false) {
        if (typeof payload.error === "string" && payload.error) shared.bgError = payload.error;
      } else {
        shared.bgError = "";
      }
      shared.bgUpdatedAt = Date.now();

      const becameNonEmptyUrl = !prevBgUrl && Boolean(shared.bgUrl);
      applyBackgroundUpdateToBrowserTabs(chatId, { activeCommand: becameNonEmptyUrl && payload.ok !== false });
      syncPayloadForegroundTabsIfPresent({ includeForegroundClosed: false, includeSnapshot: true });
      return;
    }

    // Foreground native activity: handle explicit bringToFront (e.g. browser_open(foreground:true))
    // and non-silent foreground navigate sync without corrupting bound background tabs or unrelated slots.
    const activeForegroundTabId = String(payload.activeForegroundTabId || "").trim();
    const bringToFront = payload.bringToFront === true || tracked?.bringToFront === true;
    const wantsNewTab = payload.newTab === true || tracked?.newTab === true;
    const wantsReuseTab = payload.reuseTab === true || payload.sameTab === true || tracked?.reuseTab === true;
    const normalizedPayloadUrl = payloadUrl ? normalizeNavUrl(payloadUrl) || payloadUrl : "";
    const payloadTitle = typeof payload.title === "string" ? payload.title.trim() : "";
    const isCurrentMainChat = Boolean(B?.state?.activeView?.kind === "chat" && B.state.activeView.id === chatId);
    const isNavAction = action === "navigate" || action === "new_tab";

    let released = null;
    if (phase === "end") {
      if (cmdId) {
        released = releaseTrackedNativeCmd(cmdId, { rollbackOptimistic: false, refreshUi: false });
        if (released?.target === "background") {
          updateBackgroundStatusIndicatorInPlace(chatId);
        }
      } else if ((shared.fgBusyCount || 0) > 0) {
        shared.fgBusyCount = Math.max(0, (shared.fgBusyCount || 1) - 1);
        shared.agentBusy = shared.fgBusyCount > 0;
        if (!shared.agentBusy) shared.agentActionLabel = "";
      }

      // If start created a speculative foreground tab before Swift reported the real slot ID, reconcile cleanly
      if (released?.createdOnStart && released.startTabId && explicitTabId && explicitTabId !== released.startTabId) {
        const existingTarget = cs.tabs.find((t) => t && t.id === explicitTabId && t.kind === "browser") || null;
        if (!existingTarget && !cs.tabs.some((t) => t && t.id === explicitTabId)) {
          rekeyCreatedForegroundTab(chatId, cs, released.startTabId, explicitTabId);
          released.startTabId = explicitTabId;
        } else if (existingTarget && !cs.browserTabs?.get(existingTarget.id)?.boundBgTabId) {
          discardCreatedForegroundPlaceholderTab(chatId, cs, released.startTabId);
          released.optimisticApplied = false;
          released.startTabId = "";
        }
      }
    }

    const browserTabs = getBrowserTabs(cs);
    const unboundFgTabs = browserTabs.filter((t) => !cs.browserTabs?.get(t.id)?.boundBgTabId);
    const hasAmbiguousMultiTabs = !explicitTabId && !activeForegroundTabId && browserTabs.length > 1;

    const resolveForegroundTarget = () => {
      if (bringToFront) {
        if (explicitTabId) {
          const byId = cs.tabs.find((t) => t && t.id === explicitTabId && t.kind === "browser") || null;
          if (byId) {
            if (!cs.browserTabs?.get(byId.id)?.boundBgTabId) {
              return { tab: byId, bt: ensureBrowserTabState(cs, byId.id), created: false, idMatchesNativeSlot: true };
            }
            // P1-1: When start already created a dedicated unbound tab to protect this boundBgTabId tab,
            // reuse released.startTabId on end instead of allocating a second duplicate foreground tab.
            if (phase === "end" && released?.bringToFront && released.startTabId) {
              const startedTab = cs.tabs.find((t) => t && t.id === released.startTabId && t.kind === "browser") || null;
              if (startedTab && !cs.browserTabs?.get(startedTab.id)?.boundBgTabId) {
                return { tab: startedTab, bt: ensureBrowserTabState(cs, startedTab.id), created: false, idMatchesNativeSlot: false };
              }
            }
            const created = createForegroundBrowserTab(cs, {
              url: normalizedPayloadUrl,
              title: payloadTitle,
              replaceLoneLauncher: false,
            });
            return { tab: created.tab, bt: created.bt, created: true, idMatchesNativeSlot: false };
          }
          const created = createForegroundBrowserTab(cs, {
            tabId: explicitTabId,
            url: normalizedPayloadUrl,
            title: payloadTitle,
            replaceLoneLauncher: true,
          });
          return {
            tab: created.tab,
            bt: created.bt,
            created: true,
            idMatchesNativeSlot: created.tab.id === explicitTabId,
          };
        }

        if (phase === "end" && released?.bringToFront && released.startTabId) {
          const startedTab = cs.tabs.find((t) => t && t.id === released.startTabId && t.kind === "browser") || null;
          if (startedTab && !cs.browserTabs?.get(startedTab.id)?.boundBgTabId) {
            return { tab: startedTab, bt: ensureBrowserTabState(cs, startedTab.id), created: false, idMatchesNativeSlot: true };
          }
        }

        if (wantsNewTab) {
          const created = createForegroundBrowserTab(cs, {
            tabId: "",
            url: normalizedPayloadUrl,
            title: payloadTitle,
            replaceLoneLauncher: true,
          });
          return {
            tab: created.tab,
            bt: created.bt,
            created: true,
            idMatchesNativeSlot: true,
          };
        }

        if (wantsReuseTab) {
          if (activeForegroundTabId) {
            const activeFgById = unboundFgTabs.find((t) => t.id === activeForegroundTabId) || null;
            if (activeFgById) {
              return { tab: activeFgById, bt: ensureBrowserTabState(cs, activeFgById.id), created: false, idMatchesNativeSlot: true };
            }
          }
          const activeBrowser = getActiveBrowserTab(cs);
          if (activeBrowser && !cs.browserTabs?.get(activeBrowser.id)?.boundBgTabId) {
            return { tab: activeBrowser, bt: ensureBrowserTabState(cs, activeBrowser.id), created: false, idMatchesNativeSlot: true };
          }
          const fallbackUnbound = unboundFgTabs[unboundFgTabs.length - 1] || null;
          if (fallbackUnbound) {
            return { tab: fallbackUnbound, bt: ensureBrowserTabState(cs, fallbackUnbound.id), created: false, idMatchesNativeSlot: true };
          }
          const preferredId =
            activeForegroundTabId && !cs.tabs.some((t) => t && t.id === activeForegroundTabId)
              ? activeForegroundTabId
              : "";
          const created = createForegroundBrowserTab(cs, {
            tabId: preferredId,
            url: normalizedPayloadUrl,
            title: payloadTitle,
            replaceLoneLauncher: true,
          });
          return {
            tab: created.tab,
            bt: created.bt,
            created: true,
            idMatchesNativeSlot: !activeForegroundTabId || created.tab.id === activeForegroundTabId,
          };
        }

        // Default bringToFront (!wantsNewTab && !wantsReuseTab):
        // Align reuse order with Swift foreground slot resolution (activeForegroundTabId -> exact URL -> blank -> active/existing unbound fg tab -> new tab)
        if (activeForegroundTabId) {
          const activeFgById = unboundFgTabs.find((t) => t.id === activeForegroundTabId) || null;
          if (activeFgById) {
            return { tab: activeFgById, bt: ensureBrowserTabState(cs, activeFgById.id), created: false, idMatchesNativeSlot: true };
          }
          if (!cs.tabs.some((t) => t && t.id === activeForegroundTabId)) {
            const created = createForegroundBrowserTab(cs, {
              tabId: activeForegroundTabId,
              url: normalizedPayloadUrl,
              title: payloadTitle,
              replaceLoneLauncher: true,
            });
            return { tab: created.tab, bt: created.bt, created: true, idMatchesNativeSlot: true };
          }
        }
        if (normalizedPayloadUrl) {
          const exactUrlTab = unboundFgTabs.find((t) => {
            const bt = cs.browserTabs?.get(t.id);
            return bt && normalizeNavUrl(bt.url || t.url) === normalizedPayloadUrl;
          });
          if (exactUrlTab) {
            return { tab: exactUrlTab, bt: ensureBrowserTabState(cs, exactUrlTab.id), created: false, idMatchesNativeSlot: true };
          }
        }
        const blankUnbound = unboundFgTabs.find((t) => isBlankBrowserTab(cs, t)) || null;
        if (blankUnbound) {
          return { tab: blankUnbound, bt: ensureBrowserTabState(cs, blankUnbound.id), created: false, idMatchesNativeSlot: true };
        }
        const activeBrowser = getActiveBrowserTab(cs);
        if (activeBrowser && !cs.browserTabs?.get(activeBrowser.id)?.boundBgTabId) {
          return { tab: activeBrowser, bt: ensureBrowserTabState(cs, activeBrowser.id), created: false, idMatchesNativeSlot: true };
        }
        const fallbackUnbound = unboundFgTabs[unboundFgTabs.length - 1] || null;
        if (fallbackUnbound) {
          return { tab: fallbackUnbound, bt: ensureBrowserTabState(cs, fallbackUnbound.id), created: false, idMatchesNativeSlot: true };
        }
        const created = createForegroundBrowserTab(cs, {
          url: normalizedPayloadUrl,
          title: payloadTitle,
          replaceLoneLauncher: true,
        });
        return { tab: created.tab, bt: created.bt, created: true, idMatchesNativeSlot: true };
      }

      // Standard foreground native activity (bringToFront !== true)
      if (explicitTabId) {
        const byId = cs.tabs.find((t) => t && t.id === explicitTabId && t.kind === "browser") || null;
        if (byId) {
          const bt = cs.browserTabs?.has(explicitTabId) ? cs.browserTabs.get(explicitTabId) : ensureBrowserTabState(cs, byId.id);
          return { tab: byId, bt, created: false, idMatchesNativeSlot: true };
        }
        if (
          phase === "end" &&
          payload.ok !== false &&
          isNavAction &&
          activeForegroundTabId &&
          activeForegroundTabId === explicitTabId &&
          isVisibleWorkbenchForChat(chatId) &&
          !cs.tabs.some((t) => t && t.id === explicitTabId)
        ) {
          const created = createForegroundBrowserTab(cs, {
            tabId: explicitTabId,
            url: normalizedPayloadUrl,
            title: payloadTitle,
            replaceLoneLauncher: true,
          });
          return { tab: created.tab, bt: created.bt, created: true, idMatchesNativeSlot: true };
        }
        return {
          tab: null,
          bt: cs.browserTabs?.has(explicitTabId) ? cs.browserTabs.get(explicitTabId) : null,
          created: false,
          idMatchesNativeSlot: false,
        };
      }

      if (activeForegroundTabId) {
        const activeFgById = cs.tabs.find((t) => t && t.id === activeForegroundTabId && t.kind === "browser") || null;
        if (activeFgById) {
          return { tab: activeFgById, bt: ensureBrowserTabState(cs, activeFgById.id), created: false, idMatchesNativeSlot: true };
        }
      }

      if (hasAmbiguousMultiTabs) {
        if (phase === "end" && normalizedPayloadUrl) {
          const matched = findBestForegroundBrowserTabForUrl(cs, normalizedPayloadUrl);
          if (matched) {
            return { tab: matched, bt: ensureBrowserTabState(cs, matched.id), created: false, idMatchesNativeSlot: true };
          }
        }
        return { tab: null, bt: null, created: false, idMatchesNativeSlot: false };
      }

      const activeTab = getActiveBrowserTab(cs);
      if (activeTab) {
        const bt = ensureBrowserTabState(cs, activeTab.id);
        if (bt?.boundBgTabId) {
          return { tab: null, bt: null, created: false, idMatchesNativeSlot: false };
        }
        return { tab: activeTab, bt, created: false, idMatchesNativeSlot: true };
      }

      return { tab: null, bt: getActiveOrPendingBrowserTabState(cs), created: false, idMatchesNativeSlot: true };
    };

    const resolvedFg = resolveForegroundTarget();
    const targetTab = resolvedFg.tab;
    const fgBt = resolvedFg.bt;
    const createdForegroundTab = Boolean(resolvedFg.created);
    const idMatchesNativeSlot = Boolean(resolvedFg.idMatchesNativeSlot);

    const revealForegroundTab = ({ expandWorkbench = false, syncNativeUrl = true } = {}) => {
      if (!targetTab || !fgBt) return;
      const wasServersDrawerOpen = Boolean(fgBt.serversDrawerOpen);
      const wasViewingBg = isViewingBackground(fgBt.view);
      fgBt.serversDrawerOpen = false;
      setBrowserViewingBackground(chatId, false, targetTab.id);
      if (normalizedPayloadUrl && syncNativeUrl) {
        wb.nativeCurrentUrlByChat.set(nativeUrlKey(chatId, targetTab.id), normalizedPayloadUrl);
      }
      if (cs.activeTabId && cs.activeTabId !== targetTab.id) {
        onLeavingActiveTab(chatId, cs, cs.activeTabId, targetTab.id);
      }
      cs.activeTabId = targetTab.id;
      cs.activeBrowserTabId = targetTab.id;
      let didOpenWorkbench = false;
      if (expandWorkbench) {
        openWorkbench(chatId);
        didOpenWorkbench = isCurrentMainChat;
      }
      if (getChatSlot(chatId)) {
        renderTabBar(chatId);
      }
      if (isVisibleWorkbenchForChat(chatId)) {
        updateBrowserToolbarInPlace(cs, chatId, { tabId: targetTab.id, syncBounds: false });
        updateBackgroundStatusIndicatorInPlace(chatId, targetTab.id);
        refreshBrowserWatchUi(chatId, targetTab.id);
        refreshBackgroundNoticeUi(chatId, targetTab.id);
        const slot = getChatSlot(chatId);
        const activePaneEntry = slot?.browserPanes?.get(targetTab.id) || null;
        const needForceBody =
          wasServersDrawerOpen ||
          wasViewingBg ||
          !activePaneEntry ||
          (Boolean(fgBt.url) && isBrowserTabPaneEmptyStage(chatId, targetTab.id)) ||
          (!isNativeBrowser() &&
            Boolean(fgBt.url) &&
            !queryBrowserPane(chatId, targetTab.id, "[data-wb-browser-iframe]"));
        if (needForceBody || !didOpenWorkbench) {
          renderWorkbenchShell({ forceBody: needForceBody });
        }
        if (isNativeBrowser()) {
          syncNativeBrowserBounds({ force: true });
        } else {
          syncWebBgIframeBounds(chatId);
        }
      } else if (fgBt.title || fgBt.url) {
        targetTab.title = normalizeStandardTabTitle("browser", fgBt.title || shortUrlTitle(fgBt.url));
      }
    };

    if (phase === "start") {
      // When multiple browser tabs exist and start omits tabId (without bringToFront), avoid guessing and clobbering;
      // wait for end (which carries the authoritative tabId) to update the exact tab cleanly.
      const allowOptimisticTabWrite = Boolean(fgBt && (bringToFront || !hasAmbiguousMultiTabs));
      const isNavUrlWrite = Boolean(allowOptimisticTabWrite && isNavAction && normalizedPayloadUrl);
      const isNavLoadingWrite = Boolean(
        allowOptimisticTabWrite && (isNavUrlWrite || action === "reload" || action === "back" || action === "forward"),
      );
      const navKeyTabId = targetTab ? targetTab.id : fgBt?.tabId || "";
      const navKey = allowOptimisticTabWrite ? nativeUrlKey(chatId, navKeyTabId) : "";
      const startSnapshot = allowOptimisticTabWrite
        ? {
            startTabId: fgBt.tabId || "",
            createdOnStart: createdForegroundTab,
            bringToFront,
            newTab: wantsNewTab,
            reuseTab: wantsReuseTab,
            wasEmptyBeforeStart: !fgBt.url,
            optimisticApplied: isNavUrlWrite || isNavLoadingWrite,
            optimisticUrl: isNavUrlWrite ? normalizedPayloadUrl : "",
            optimisticLoading: isNavLoadingWrite,
            prevUrl: fgBt.url || "",
            prevTabUrl: targetTab ? targetTab.url || "" : "",
            hadNativeUrl: wb.nativeCurrentUrlByChat.has(navKey),
            prevNativeUrl: wb.nativeCurrentUrlByChat.get(navKey),
            prevLoading: Boolean(fgBt.loading),
          }
        : {
            startTabId: "",
            createdOnStart: false,
            bringToFront,
            newTab: wantsNewTab,
            reuseTab: wantsReuseTab,
            wasEmptyBeforeStart: false,
            optimisticApplied: false,
            optimisticUrl: "",
            optimisticLoading: false,
          };

      const shouldIncrement = cmdId
        ? trackNativeCmd(cmdId, {
            chatId,
            target: "foreground",
            tabId: explicitTabId,
            action,
            ...startSnapshot,
          })
        : true;
      if (shouldIncrement) {
        shared.fgBusyCount = (shared.fgBusyCount || 0) + 1;
      }
      shared.agentBusy = true;
      shared.agentActionLabel = describeBrowserAction(action, normalizedPayloadUrl ? { url: normalizedPayloadUrl } : {});
      if (allowOptimisticTabWrite) {
        if (isNavUrlWrite) {
          fgBt.url = normalizedPayloadUrl;
          if (targetTab) targetTab.url = normalizedPayloadUrl;
          if (idMatchesNativeSlot && (targetTab || !browserTabs.length)) {
            wb.nativeCurrentUrlByChat.set(navKey, normalizedPayloadUrl);
          }
          fgBt.loading = true;
          fgBt.error = "";
        } else if (isNavLoadingWrite) {
          fgBt.loading = true;
        }
        if (payloadTitle && !fgBt.title) {
          fgBt.title = payloadTitle;
        }
        if (bringToFront && targetTab) {
          revealForegroundTab({ expandWorkbench: true, syncNativeUrl: idMatchesNativeSlot });
        } else {
          updateBrowserToolbarInPlace(cs, chatId, { tabId: fgBt.tabId, syncBounds: false });
        }
      }
      updateAgentBusyIndicatorInPlace(chatId, allowOptimisticTabWrite ? fgBt.tabId || "" : "");
      syncPayloadForegroundTabsIfPresent({ includeForegroundClosed: false, includeSnapshot: false });
      return;
    }

    const closedFgIdOnEnd =
      payload.ok !== false ? String(payload.closedTabId || (action === "close_tab" ? explicitTabId : "")).trim() : "";
    if (closedFgIdOnEnd && (action === "close_tab" || !targetTab || closedFgIdOnEnd === targetTab.id)) {
      if (released?.optimisticApplied) {
        rollbackOptimisticForegroundStart(released);
      }
      syncPayloadForegroundTabsIfPresent({ includeForegroundClosed: true, includeSnapshot: true });
      updateAgentBusyIndicatorInPlace(chatId, "");
      return;
    }

    // If start optimistically touched a different tab than the authoritative tab reported on end, roll it back cleanly
    const actualTabId = fgBt ? fgBt.tabId || "" : explicitTabId;
    if (released?.optimisticApplied && released.startTabId !== actualTabId) {
      rollbackOptimisticForegroundStart(released);
    }

    if (fgBt) {
      const prevFgUrl = fgBt.url || "";
      const wasEmptyBeforeStart = Boolean(
        released && released.startTabId === (fgBt.tabId || "") && released.wasEmptyBeforeStart,
      );
      const urlChanged = Boolean(normalizedPayloadUrl && normalizedPayloadUrl !== prevFgUrl);
      if (normalizedPayloadUrl) {
        fgBt.url = normalizedPayloadUrl;
        if (targetTab) targetTab.url = normalizedPayloadUrl;
        if (idMatchesNativeSlot && (targetTab || !browserTabs.length)) {
          wb.nativeCurrentUrlByChat.set(nativeUrlKey(chatId, targetTab ? targetTab.id : fgBt.tabId), normalizedPayloadUrl);
        }
      }
      if (typeof payload.title === "string" && (payload.title || (payload.ok !== false && urlChanged))) {
        fgBt.title = payload.title;
      }
      fgBt.loading = payload.loading !== undefined ? Boolean(payload.loading) : false;
      if (payload.ok === false) {
        if (typeof payload.error === "string" && payload.error) fgBt.error = payload.error;
      } else {
        fgBt.error = "";
      }

      if (bringToFront && targetTab) {
        revealForegroundTab({ expandWorkbench: true, syncNativeUrl: idMatchesNativeSlot });
      } else {
        const curActiveTab = cs.tabs.find((t) => t && t.id === cs.activeTabId) || null;
        const curActiveBt = curActiveTab?.kind === "browser" ? cs.browserTabs?.get(curActiveTab.id) || null : null;
        const curPaneEl = curActiveTab?.kind === "browser" ? getBrowserTabPaneEl(chatId, curActiveTab.id) : null;
        const focusInsideCurPane = isNodeInsideElement(
          curPaneEl,
          typeof document !== "undefined" ? document.activeElement : null,
        );
        const shouldRevealExplicitFgNav = Boolean(
          isNavAction &&
            payload.ok !== false &&
            targetTab &&
            !fgBt.boundBgTabId &&
            explicitTabId &&
            targetTab.id === explicitTabId &&
            isVisibleWorkbenchForChat(chatId) &&
            !focusInsideCurPane &&
            ((activeForegroundTabId && activeForegroundTabId === targetTab.id) ||
              cs.activeTabId === targetTab.id ||
              Boolean(curActiveBt && isViewingBackground(curActiveBt.view)) ||
              Boolean(curActiveTab?.kind === "browser" && isBlankBrowserTab(cs, curActiveTab))),
        );

        if (shouldRevealExplicitFgNav) {
          revealForegroundTab({ expandWorkbench: false, syncNativeUrl: idMatchesNativeSlot });
        } else {
          updateBrowserToolbarInPlace(cs, chatId, { tabId: fgBt.tabId, syncBounds: false });

          const activeTab = cs.tabs.find((t) => t.id === cs.activeTabId);
          const isCurrentVisibleFgTab =
            Boolean(fgBt.url) &&
            payload.ok !== false &&
            isVisibleWorkbenchForChat(chatId) &&
            !isViewingBackground(fgBt.view) &&
            !fgBt.serversDrawerOpen &&
            activeTab?.kind === "browser" &&
            (!fgBt.tabId || activeTab.id === fgBt.tabId);

          if (isCurrentVisibleFgTab) {
            const emptyStage = isBrowserTabPaneEmptyStage(chatId, fgBt.tabId);
            const paneEl = fgBt.tabId ? getBrowserTabPaneEl(chatId, fgBt.tabId) : null;
            const focusInsidePane = isNodeInsideElement(
              paneEl,
              typeof document !== "undefined" ? document.activeElement : null,
            );
            if ((wasEmptyBeforeStart || emptyStage) && !focusInsidePane) {
              renderWorkbenchShell({ forceBody: true });
            } else if ((!prevFgUrl || wasEmptyBeforeStart || emptyStage) && isNativeBrowser()) {
              scheduleNativeBrowserBoundsSync({ force: true, defer: true });
            }
          }
        }
      }
    }
    updateAgentBusyIndicatorInPlace(chatId, fgBt?.tabId || "");
    syncPayloadForegroundTabsIfPresent({ includeForegroundClosed: true, includeSnapshot: true });
  }

  function onBrowserTelemetryEvent(payload) {
    if (!payload || !payload.chatId) return;
    const telemetrySource = String(payload.source || "").trim().toLowerCase();
    const closedFgTabId = telemetrySource === "foreground" ? String(payload.closedTabId || "").trim() : "";
    const evictedFgTabIds = Array.isArray(payload.evictedForegroundTabIds) ? payload.evictedForegroundTabIds : null;
    if (
      closedFgTabId ||
      (evictedFgTabIds && evictedFgTabIds.length > 0) ||
      (Array.isArray(payload.foregroundTabs) && payload.foregroundTabs.length > 0) ||
      (payload.activeForegroundTabId && (payload.foregroundNavState?.url || payload.foregroundNavState?.loading))
    ) {
      applyServerForegroundTabsSnapshot(payload.chatId, {
        foregroundTabs: payload.foregroundTabs,
        activeForegroundTabId: payload.activeForegroundTabId || "",
        foregroundNavState: payload.foregroundNavState || null,
        evictedForegroundTabIds: evictedFgTabIds,
        closedTabId: closedFgTabId,
        fromHydrate: false,
        alignActiveTab: false,
      });
    }
    if (
      (Array.isArray(payload.backgroundTabs) && payload.backgroundTabs.length > 0) ||
      (Array.isArray(payload.evictedTabIds) && payload.evictedTabIds.length > 0)
    ) {
      applyServerBackgroundTabsSnapshot(payload.chatId, {
        backgroundTabs: payload.backgroundTabs,
        activeBackgroundTabId: payload.activeBackgroundTabId || "",
        evictedTabIds: payload.evictedTabIds,
        activeCommand: false,
        allowAutoFollowSwitch: false,
      });
    }
    const cs = wb.chatStates.get(payload.chatId);
    if (!cs) return;
    const shared = cs.browserShared;
    const clearedScope = String(payload.clearedScope || "").toLowerCase();
    if (clearedScope) {
      let cleared = false;
      if ((clearedScope === "console" || clearedScope === "all") && shared.consoleLogs.length > 0) {
        shared.consoleLogs = [];
        cleared = true;
      }
      if ((clearedScope === "network" || clearedScope === "all") && shared.networkLogs.length > 0) {
        shared.networkLogs = [];
        cleared = true;
      }
      if ((cleared || !payload.summary) && isVisibleWorkbenchForChat(payload.chatId)) {
        updateDevtoolsInPlace(payload.chatId);
        return;
      }
    }
    const sum = payload.summary;
    if (isVisibleWorkbenchForChat(payload.chatId) && sum && shared.consoleLogs.length === 0 && shared.networkLogs.length === 0) {
      const problems = Number(sum.errorCount || 0) + Number(sum.failedNetworkCount || 0);
      const total = problems > 0 ? problems : Number(sum.consoleTotal || 0) + Number(sum.networkTotal || 0);
      const applyIndicators = (rootEl) => {
        if (!rootEl || typeof rootEl.querySelector !== "function") return;
        const badgeEl = rootEl.querySelector("[data-wb-devtools-badge]");
        if (badgeEl) {
          badgeEl.textContent = String(total > 99 ? "99+" : total);
          badgeEl.classList.toggle("is-err", problems > 0);
          badgeEl.classList.toggle("hidden", total === 0);
        }
        const moreDot = rootEl.querySelector("[data-wb-browser-more-dot]");
        if (moreDot) {
          moreDot.classList.toggle("hidden", problems === 0);
        }
        const moreBtn = rootEl.querySelector("[data-wb-browser-more-btn]");
        if (moreBtn) {
          moreBtn.title = problems > 0 ? `更多操作（${problems} 项控制台/网络异常）` : "更多操作";
        }
      };
      const slot = getChatSlot(payload.chatId);
      if (slot?.browserPanes && slot.browserPanes.size > 0) {
        for (const paneEntry of slot.browserPanes.values()) {
          applyIndicators(paneEntry.paneEl);
        }
      } else {
        applyIndicators(getChatSlotEl(payload.chatId));
      }
    }
  }

  function syncChatCachedActiveWatches(chatId, watches) {
    const cid = String(chatId || "").trim();
    if (!cid || !Array.isArray(watches)) return false;
    const cloneWatches = () => watches.map((w) => (w && typeof w === "object" ? { ...w } : w));
    let updated = false;
    const chat = getChatById(cid);
    if (chat) {
      chat.activeBrowserWatches = cloneWatches();
      updated = true;
    }
    if (Array.isArray(B?.state?.chats)) {
      for (const item of B.state.chats) {
        if (item && item.id === cid && item !== chat) {
          item.activeBrowserWatches = cloneWatches();
          updated = true;
        }
      }
    }
    return updated;
  }

  function refreshBrowserWatchUi(chatId, tabId = "") {
    const cid = String(chatId || "").trim();
    if (!cid) return false;
    const watchUi = typeof window !== "undefined" ? window.WorkbenchBrowserWatchUI : null;
    if (!watchUi || typeof watchUi.renderInto !== "function") return false;

    const cs = wb.chatStates.get(cid);
    const slot = getChatSlot(cid);
    if (!cs || !slot) return false;

    const filterTabId = String(tabId || "").trim();
    const targets = [];
    if (slot.browserPanes && slot.browserPanes.size > 0) {
      for (const [paneTabId, paneEntry] of slot.browserPanes.entries()) {
        if (filterTabId && paneTabId !== filterTabId) continue;
        const slotEl = paneEntry?.paneEl?.querySelector?.("[data-wb-browser-watch-slot]");
        if (!slotEl) continue;
        const bt = cs.browserTabs?.get(paneTabId) || getActiveOrPendingBrowserTabState(cs);
        targets.push({ tabId: paneTabId, slotEl, bt });
      }
    } else {
      const slotEl = queryBrowserPane(cid, filterTabId, "[data-wb-browser-watch-slot]");
      if (slotEl) {
        const bt =
          (filterTabId && cs.browserTabs?.get(filterTabId)) ||
          getActiveOrPendingBrowserTabState(cs);
        targets.push({ tabId: bt?.tabId || filterTabId, slotEl, bt });
      }
    }

    if (!targets.length) return false;

    const applyWatchActionResponse = (res) => {
      const nextWatches = Array.isArray(res?.watches)
        ? res.watches
        : Array.isArray(res?.activeWatches)
          ? res.activeWatches
          : null;
      if (!Array.isArray(nextWatches)) return;
      wb.liveWatchTouchedChats.add(cid);
      const synced = watchUi.setWatches?.(cid, nextWatches) || [];
      syncChatCachedActiveWatches(cid, synced);
      const changed = refreshBrowserWatchUi(cid);
      if (!changed && isVisibleWorkbenchForChat(cid) && isNativeBrowser()) {
        const syncAfterAction = () => {
          if (isVisibleWorkbenchForChat(cid)) {
            syncNativeBrowserBounds({ force: true });
          }
        };
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(syncAfterAction);
        } else {
          syncAfterAction();
        }
      }
    };

    const onManualResume = async (watch) => {
      const wid = String(watch?.id || "").trim();
      if (!wid || !B?.api) return;
      try {
        const res = await B.api(
          `/api/chats/${encodeURIComponent(cid)}/browser/watches/${encodeURIComponent(wid)}/resume`,
          { method: "POST" },
        );
        applyWatchActionResponse(res);
      } catch (err) {
        B?.showToast?.(`触发继续失败: ${err?.message || err}`, true);
      }
    };

    const onCancel = async (watch) => {
      const wid = String(watch?.id || "").trim();
      if (!wid || !B?.api) return;
      try {
        const res = await B.api(
          `/api/chats/${encodeURIComponent(cid)}/browser/watches/${encodeURIComponent(wid)}`,
          { method: "DELETE" },
        );
        applyWatchActionResponse(res);
      } catch (err) {
        B?.showToast?.(`取消监测失败: ${err?.message || err}`, true);
      }
    };

    let visibilityChanged = false;
    for (const item of targets) {
      const { slotEl, bt } = item;
      const wasHidden = Boolean(slotEl.classList?.contains("hidden"));
      const bView = bt?.view || cs.browser;
      watchUi.renderInto(slotEl, cid, {
        viewingBackground: isViewingBackground(bView),
        boundBgTabId: bt?.boundBgTabId || "",
        foregroundTabId: bt?.tabId || item.tabId || "",
        onManualResume,
        onCancel,
      });
      const isNowHidden = Boolean(slotEl.classList?.contains("hidden"));
      if (wasHidden !== isNowHidden) {
        visibilityChanged = true;
      }
    }

    if (visibilityChanged && isVisibleWorkbenchForChat(cid)) {
      if (isNativeBrowser()) {
        const syncAfterLayout = () => {
          if (isVisibleWorkbenchForChat(cid)) {
            syncNativeBrowserBounds({ force: true });
          }
        };
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(syncAfterLayout);
        } else {
          syncAfterLayout();
        }
      } else {
        syncWebBgIframeBounds(cid);
      }
    }

    return visibilityChanged;
  }

  function buildBackgroundNoticeHtml(notice, { unreadCount = 0 } = {}) {
    if (!notice || !notice.bgTabId) return "";
    const bgIdEsc = esc(notice.bgTabId);
    const label = String(notice.title || (notice.url ? shortUrlTitle(notice.url) : "") || notice.bgTabId).trim();
    const fullTip = notice.url ? `后台已打开 ${label} (${notice.url})` : `后台已打开 ${label}`;
    return (
      `<div class="wb-bg-notice-banner" data-wb-bg-notice-bg-id="${bgIdEsc}" role="status" aria-live="polite">` +
      `<div class="wb-bg-notice-main">` +
      `<span class="wb-bg-notice-dot" aria-hidden="true"></span>` +
      `<span class="wb-bg-notice-text" title="${esc(fullTip)}">` +
      `<span class="wb-bg-notice-prefix">后台已打开</span>` +
      `<span class="wb-bg-notice-title">${esc(label)}</span>` +
      (unreadCount > 1 ? `<span class="wb-bg-notice-count">${unreadCount} 个未查看</span>` : "") +
      `</span>` +
      `</div>` +
      `<div class="wb-bg-notice-actions">` +
      `<button type="button" class="wb-bg-notice-btn wb-bg-notice-btn-primary" data-wb-bg-notice-view="${bgIdEsc}">查看</button>` +
      `<button type="button" class="wb-bg-notice-btn" data-wb-bg-notice-follow="${bgIdEsc}">恢复跟随</button>` +
      `<button type="button" class="wb-bg-notice-btn wb-bg-notice-btn-dismiss" data-wb-bg-notice-dismiss="${bgIdEsc}" aria-label="关闭提示">关闭</button>` +
      `</div>` +
      `</div>`
    );
  }

  function viewBackgroundTabFromNotice(chatId, bgTabId, { resumeFollow = false } = {}) {
    const cid = String(chatId || "").trim();
    const cs = cid ? wb.chatStates.get(cid) : null;
    if (!cs?.browserShared) return false;
    const shared = cs.browserShared;
    const targetBgId = String(bgTabId || shared.bgNotice?.bgTabId || shared.activeBgTabId || "").trim();
    let mapped = targetBgId ? findMappedWorkbenchTabForBgTab(cs, targetBgId) : null;
    if (!mapped && resumeFollow && shared.activeBgTabId) {
      mapped = findMappedWorkbenchTabForBgTab(cs, shared.activeBgTabId);
    }
    if (!mapped) {
      shared.bgNotice = null;
      refreshBackgroundNoticeUi(cid);
      return false;
    }

    const { tab: mappedTab, bt: mappedBt } = mapped;
    const resolvedBgId = String(mappedBt.boundBgTabId || targetBgId).trim();
    if (resumeFollow) {
      shared.bgTabFollowPaused = false;
      mappedBt.autoSyncBg = true;
      mappedBt.bgManualPause = false;
      mappedBt.bgFollowDetached = false;
    }
    if (resolvedBgId) {
      clearBgTabUnread(cs, resolvedBgId);
    }
    shared.bgNotice = null;
    const wasServersDrawerOpen = Boolean(mappedBt.serversDrawerOpen);
    mappedBt.serversDrawerOpen = false;
    mappedBt.remoteViewAutoPreferred = true;
    setBrowserViewingBackground(cid, true, mappedTab.id);

    const needTabSwitch = cs.activeTabId !== mappedTab.id;
    if (needTabSwitch) {
      onLeavingActiveTab(cid, cs, cs.activeTabId, mappedTab.id);
      cs.activeTabId = mappedTab.id;
      cs.activeBrowserTabId = mappedTab.id;
    }

    if (getChatSlot(cid)) {
      renderTabBar(cid);
    }
    updateBackgroundStatusIndicatorInPlace(cid);
    updateBrowserToolbarInPlace(cs, cid, { tabId: mappedTab.id, syncBounds: false });
    refreshBrowserWatchUi(cid, mappedTab.id);
    refreshBackgroundNoticeUi(cid);

    if (isVisibleWorkbenchForChat(cid)) {
      const slot = getChatSlot(cid);
      const paneEntry = slot?.browserPanes?.get(mappedTab.id) || null;
      const viewport = queryBrowserPane(cid, mappedTab.id, "[data-wb-browser-viewport]");
      const needForceBody =
        wasServersDrawerOpen ||
        !viewport ||
        viewport.getAttribute?.("data-wb-viewport-mode") === "empty" ||
        viewport.getAttribute?.("data-wb-viewport-mode") === "servers" ||
        paneEntry?.viewportMode === "empty" ||
        paneEntry?.viewportMode === "servers" ||
        (!paneEntry && (slot?.lastBrowserViewportMode === "empty" || slot?.lastBrowserViewportMode === "servers"));
      if (needTabSwitch || needForceBody) {
        renderWorkbenchShell({ forceBody: needForceBody });
      }
      if (isNativeBrowser()) {
        syncNativeBrowserBounds({ force: true });
      } else {
        syncWebBgIframeBounds(cid);
      }
    }
    return true;
  }

  function dismissBackgroundNotice(chatId, bgTabId = "") {
    const cid = String(chatId || "").trim();
    const cs = cid ? wb.chatStates.get(cid) : null;
    if (!cs?.browserShared) return false;
    const shared = cs.browserShared;
    const notice = shared.bgNotice;
    if (!notice) return false;
    const targetBgId = String(bgTabId || notice.bgTabId || "").trim();
    if (targetBgId && notice.bgTabId !== targetBgId) return false;
    shared.dismissedBgNoticeKey = `${notice.bgTabId}|${notice.url || ""}`;
    shared.bgNotice = null;
    refreshBackgroundNoticeUi(cid);
    return true;
  }

  function bindBackgroundNoticeSlotClick(slotEl, chatId) {
    if (!slotEl || typeof slotEl.addEventListener !== "function") return;
    slotEl._wbBgNoticeChatId = chatId;
    if (slotEl._wbBgNoticeBound) return;
    slotEl._wbBgNoticeBound = true;
    slotEl.addEventListener("click", (ev) => {
      const target = ev?.target;
      if (!target) return;
      const cid = slotEl._wbBgNoticeChatId || chatId;
      const viewBtn =
        typeof target.closest === "function"
          ? target.closest("[data-wb-bg-notice-view]")
          : target.getAttribute?.("data-wb-bg-notice-view") !== null
            ? target
            : null;
      if (viewBtn) {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        viewBackgroundTabFromNotice(cid, viewBtn.getAttribute?.("data-wb-bg-notice-view") || "", { resumeFollow: false });
        return;
      }
      const followBtn =
        typeof target.closest === "function"
          ? target.closest("[data-wb-bg-notice-follow]")
          : target.getAttribute?.("data-wb-bg-notice-follow") !== null
            ? target
            : null;
      if (followBtn) {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        viewBackgroundTabFromNotice(cid, followBtn.getAttribute?.("data-wb-bg-notice-follow") || "", { resumeFollow: true });
        return;
      }
      const dismissBtn =
        typeof target.closest === "function"
          ? target.closest("[data-wb-bg-notice-dismiss]")
          : target.getAttribute?.("data-wb-bg-notice-dismiss") !== null
            ? target
            : null;
      if (dismissBtn) {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        dismissBackgroundNotice(cid, dismissBtn.getAttribute?.("data-wb-bg-notice-dismiss") || "");
      }
    });
  }

  function refreshBackgroundNoticeUi(chatId, tabId = "") {
    const cid = String(chatId || "").trim();
    if (!cid) return false;
    const cs = wb.chatStates.get(cid);
    const slot = getChatSlot(cid);
    if (!cs || !slot) return false;

    const shared = cs.browserShared;
    let notice = shared?.bgNotice || null;
    let mapped = notice?.bgTabId && shared?.bgTabs?.has(notice.bgTabId) ? findMappedWorkbenchTabForBgTab(cs, notice.bgTabId) : null;
    if (notice && !mapped) {
      shared.bgNotice = null;
      notice = null;
    }

    const unreadCount = shared?.unreadBgTabIds instanceof Set ? shared.unreadBgTabIds.size : 0;
    const filterTabId = String(tabId || "").trim();
    const targets = [];
    if (slot.browserPanes && slot.browserPanes.size > 0) {
      for (const [paneTabId, paneEntry] of slot.browserPanes.entries()) {
        if (filterTabId && paneTabId !== filterTabId) continue;
        const slotEl = paneEntry?.paneEl?.querySelector?.("[data-wb-bg-notice-slot]");
        if (!slotEl) continue;
        const bt = cs.browserTabs?.get(paneTabId) || getActiveOrPendingBrowserTabState(cs);
        targets.push({ tabId: paneTabId, slotEl, bt });
      }
    } else {
      const slotEl = queryBrowserPane(cid, filterTabId, "[data-wb-bg-notice-slot]");
      if (slotEl) {
        const bt = (filterTabId && cs.browserTabs?.get(filterTabId)) || getActiveOrPendingBrowserTabState(cs);
        targets.push({ tabId: bt?.tabId || filterTabId, slotEl, bt });
      }
    }
    if (!targets.length) return false;

    let visibilityChanged = false;
    for (const item of targets) {
      const { slotEl, bt } = item;
      bindBackgroundNoticeSlotClick(slotEl, cid);
      const wasHidden = Boolean(slotEl.classList?.contains("hidden"));
      const paneViewingTargetBg = Boolean(
        notice && mapped && item.tabId === mapped.tab.id && isViewingBackground(bt?.view),
      );
      const shouldShow = Boolean(notice && mapped && !paneViewingTargetBg);
      if (!shouldShow) {
        slotEl.classList?.add("hidden");
        if (slotEl.innerHTML !== "") slotEl.innerHTML = "";
        slotEl._wbBgNoticeRenderKey = "";
      } else {
        const nextKey = `${notice.bgTabId}\u0000${notice.url || ""}\u0000${notice.title || ""}\u0000${unreadCount}`;
        slotEl.classList?.remove("hidden");
        if (wasHidden || slotEl._wbBgNoticeRenderKey !== nextKey || !slotEl.innerHTML) {
          slotEl.innerHTML = buildBackgroundNoticeHtml(notice, { unreadCount });
          slotEl._wbBgNoticeRenderKey = nextKey;
        }
      }
      const isNowHidden = Boolean(slotEl.classList?.contains("hidden"));
      if (wasHidden !== isNowHidden) {
        visibilityChanged = true;
      }
    }

    if (visibilityChanged && isVisibleWorkbenchForChat(cid)) {
      if (isNativeBrowser()) {
        const syncAfterLayout = () => {
          if (isVisibleWorkbenchForChat(cid)) {
            syncNativeBrowserBounds({ force: true });
          }
        };
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(syncAfterLayout);
        } else {
          syncAfterLayout();
        }
      } else {
        syncWebBgIframeBounds(cid);
      }
    }

    return visibilityChanged;
  }

  function onBrowserWatchUpdatedEvent(payload) {
    if (!payload || typeof payload !== "object") return;
    const watchUi = typeof window !== "undefined" ? window.WorkbenchBrowserWatchUI : null;
    const res = watchUi?.applyEvent?.(payload);
    const chatId = String(res?.chatId || payload.chatId || payload.watch?.chatId || "").trim();
    if (!chatId) return;

    wb.liveWatchTouchedChats.add(chatId);
    const latestWatches = Array.isArray(res?.activeWatches)
      ? res.activeWatches
      : typeof watchUi?.getActiveWatches === "function"
        ? watchUi.getActiveWatches(chatId)
        : Array.isArray(payload.activeWatches)
          ? payload.activeWatches
          : null;
    if (Array.isArray(latestWatches)) {
      syncChatCachedActiveWatches(chatId, latestWatches);
    }

    let didBringToFront = false;
    const isCurrentMainChat = Boolean(
      B?.state?.activeView?.kind === "chat" && B.state.activeView.id === chatId,
    );
    const hasChatState = wb.chatStates.has(chatId);

    if (res?.shouldBringToFront && res.targetWatch && (isCurrentMainChat || hasChatState)) {
      const watch = res.targetWatch;
      const cs = getOrCreateChatState(chatId);
      const shared = cs.browserShared;
      const watchTarget =
        String(watch.target || "").trim().toLowerCase() === "foreground" ? "foreground" : "background";
      const watchTabId = String(watch.tabId || "").trim();
      const watchUrl = normalizeNavUrl(watch.lastUrl || watch.baselineUrl || "");

      if (watchTarget === "background") {
        const bgTid = watchTabId || shared.activeBgTabId || "bg-1";
        const prevActiveBgTabId = String(shared.activeBgTabId || "").trim();
        const existingBg = shared.bgTabs instanceof Map ? shared.bgTabs.get(bgTid) : null;
        const resolvedUrl = watchUrl || existingBg?.url || shared.bgUrl || "";
        const resolvedTitle = String(watch.lastTitle || watch.baselineTitle || existingBg?.title || "").trim();
        upsertLocalBgTab(
          cs,
          bgTid,
          {
            ...(resolvedUrl ? { url: resolvedUrl } : {}),
            ...(resolvedTitle ? { title: resolvedTitle } : {}),
          },
          { makeActive: true, touch: true },
        );
        reconcileBackgroundWorkbenchTabs(chatId, {
          activeCommand: false,
          prevActiveBgTabId,
          allowAutoFollowSwitch: false,
        });

        let mapped = findMappedWorkbenchTabForBgTab(cs, bgTid);
        if (!mapped) {
          const reusable = cs.tabs.find((t) => {
            if (!t || t.kind !== "browser") return false;
            const bt = cs.browserTabs.get(t.id);
            if (bt?.boundBgTabId) return false;
            if (t.autoSyncBg === false || bt?.autoSyncBg === false) return false;
            return isBlankBrowserTab(cs, t);
          });
          if (reusable) {
            const rBt = ensureBrowserTabState(cs, reusable.id);
            rBt.boundBgTabId = bgTid;
            if (resolvedUrl && !reusable.url) reusable.url = resolvedUrl;
            mapped = { tab: reusable, bt: rBt };
          } else {
            const newTab = {
              id: `tab-${wb.tabSeq++}`,
              kind: "browser",
              title: normalizeStandardTabTitle(
                "browser",
                resolvedTitle || (resolvedUrl ? shortUrlTitle(resolvedUrl) : "浏览器"),
              ),
              path: "",
              resourceId: "",
              url: resolvedUrl || "",
            };
            const newBt = ensureBrowserTabState(cs, newTab.id, {
              boundBgTabId: bgTid,
              autoSyncBg: true,
              viewingBackground: true,
              bgFollowDetached: false,
              bgManualPause: false,
            });
            cs.tabs.push(newTab);
            mapped = { tab: newTab, bt: newBt };
          }
        }

        if (mapped) {
          clearBgTabUnread(cs, bgTid);
          mapped.bt.autoSyncBg = true;
          mapped.bt.bgManualPause = false;
          mapped.bt.bgFollowDetached = false;
          mapped.bt.serversDrawerOpen = false;
          mapped.bt.remoteViewAutoPreferred = true;
          if (!isNativeBrowser() && wb.remoteStream.connected) {
            mapped.bt.remoteViewMode = "native";
            wb.remoteStream.everEnabled = true;
          }
          setBrowserViewingBackground(chatId, true, mapped.tab.id);
          if (cs.activeTabId && cs.activeTabId !== mapped.tab.id) {
            onLeavingActiveTab(chatId, cs, cs.activeTabId, mapped.tab.id);
          }
          cs.activeTabId = mapped.tab.id;
          cs.activeBrowserTabId = mapped.tab.id;
          openWorkbench(chatId);
          if (getChatSlot(chatId)) {
            renderTabBar(chatId);
          }
          syncLiveBackgroundViewIfVisible(chatId, mapped.tab.id);
          refreshBackgroundNoticeUi(chatId);
          didBringToFront = true;
        }
      } else {
        const watchTitle = String(watch.lastTitle || watch.baselineTitle || "").trim();
        // (a) Direct tabId hit in cs.tabs
        let targetTab =
          (watchTabId && cs.tabs.find((t) => t && t.id === watchTabId && t.kind === "browser")) || null;

        // (b) Fallback: match by watchUrl (exact -> origin+pathname -> hostname) among foreground/loaded tabs
        if (!targetTab && watchUrl) {
          targetTab = findBestForegroundBrowserTabForUrl(cs, watchUrl);
        }

        // (c) If still unmatched, create/reuse cleanly without keeping an old different-site URL or hijacking a bg-mapped tab
        if (!targetTab) {
          if (watchTabId && !cs.tabs.some((t) => t && t.id === watchTabId)) {
            targetTab = createForegroundBrowserTab(cs, {
              tabId: watchTabId,
              url: watchUrl,
              title: watchTitle,
              replaceLoneLauncher: true,
            }).tab;
          } else {
            const blankUnbound =
              getBrowserTabs(cs).find((t) => !cs.browserTabs?.get(t.id)?.boundBgTabId && isBlankBrowserTab(cs, t)) ||
              null;
            if (blankUnbound) {
              targetTab = blankUnbound;
            } else if (!watchUrl) {
              const activeBrowser = getActiveBrowserTab(cs);
              if (activeBrowser && !cs.browserTabs?.get(activeBrowser.id)?.boundBgTabId) {
                targetTab = activeBrowser;
              } else {
                targetTab = createForegroundBrowserTab(cs, {
                  url: "",
                  title: watchTitle,
                  replaceLoneLauncher: true,
                }).tab;
              }
            } else {
              // Active browser tab holds a different site or is bound to a background tab -> create a dedicated foreground tab
              targetTab = createForegroundBrowserTab(cs, {
                url: watchUrl,
                title: watchTitle,
                replaceLoneLauncher: true,
              }).tab;
            }
          }
        }

        const targetBt = ensureBrowserTabState(cs, targetTab.id);
        const wasServersDrawerOpen = Boolean(targetBt.serversDrawerOpen);
        if (watchUrl) {
          const curTargetUrl = normalizeNavUrl(targetBt.url || "");
          if (!curTargetUrl || curTargetUrl !== watchUrl) {
            targetBt.url = watchUrl;
            targetTab.url = watchUrl;
            const nextTitle = watchTitle || shortUrlTitle(watchUrl);
            targetBt.title = nextTitle;
            targetTab.title = normalizeStandardTabTitle("browser", nextTitle);
          } else if (watchTitle && !targetBt.title) {
            targetBt.title = watchTitle;
            targetTab.title = normalizeStandardTabTitle("browser", watchTitle);
          }
        }
        // Sync nativeCurrentUrlByChat BEFORE openWorkbench / syncNativeBrowserBounds so navigateNativeIfNeeded
        // reveals the already-loaded foreground slot cleanly without navigating back to an old URL or reloading modals.
        if (targetBt.url) {
          wb.nativeCurrentUrlByChat.set(nativeUrlKey(chatId, targetTab.id), targetBt.url);
        }
        targetBt.serversDrawerOpen = false;
        targetBt.remoteViewAutoPreferred = true;
        if (!isNativeBrowser() && wb.remoteStream.connected) {
          targetBt.remoteViewMode = "native";
          wb.remoteStream.everEnabled = true;
        }
        setBrowserViewingBackground(chatId, false, targetTab.id);
        if (cs.activeTabId && cs.activeTabId !== targetTab.id) {
          onLeavingActiveTab(chatId, cs, cs.activeTabId, targetTab.id);
        }
        cs.activeTabId = targetTab.id;
        cs.activeBrowserTabId = targetTab.id;
        openWorkbench(chatId);
        if (getChatSlot(chatId)) {
          renderTabBar(chatId);
        }
        if (isVisibleWorkbenchForChat(chatId)) {
          updateBrowserToolbarInPlace(cs, chatId, { tabId: targetTab.id, syncBounds: false });
          updateBackgroundStatusIndicatorInPlace(chatId, targetTab.id);
          const targetRemoteNative = isRemoteNativeStreamActive(targetBt);
          const needForceBody =
            wasServersDrawerOpen ||
            (Boolean(targetBt.url) && isBrowserTabPaneEmptyStage(chatId, targetTab.id)) ||
            (!isNativeBrowser() &&
              (targetRemoteNative
                ? !queryBrowserPane(chatId, targetTab.id, "[data-wb-remote-stage-host]")
                : Boolean(targetBt.url) && !queryBrowserPane(chatId, targetTab.id, "[data-wb-browser-iframe]")));
          if (needForceBody) {
            renderWorkbenchShell({ forceBody: true });
          } else if (!isNativeBrowser()) {
            if (targetRemoteNative) {
              const targetPane = getBrowserTabPaneEntry(chatId, targetTab.id);
              if (targetPane) {
                mountOrUpdateRemoteStageForPane(getChatById(chatId), cs, targetTab, targetPane, targetPane.paneEl);
              }
            }
            syncWebBgIframeBounds(chatId);
          }
        }
        didBringToFront = true;
      }
    }

    const visibilityChanged = refreshBrowserWatchUi(chatId);
    if (didBringToFront && !visibilityChanged && isVisibleWorkbenchForChat(chatId) && isNativeBrowser()) {
      const syncAfterFocus = () => {
        if (isVisibleWorkbenchForChat(chatId)) {
          syncNativeBrowserBounds({ force: true });
        }
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(syncAfterFocus);
      } else {
        syncAfterFocus();
      }
    }
  }

  function onChatRemoved(chatId) {
    if (!chatId) return;
    wb.liveWatchTouchedChats.delete(chatId);
    window.WorkbenchBrowserWatchUI?.clearChat?.(chatId);
    const cs = wb.chatStates.get(chatId);
    if (cs?.browserShared?.telemetryFlushTimer) {
      clearTimeout(cs.browserShared.telemetryFlushTimer);
    }
    for (const [cmdId, entry] of wb.activeNativeCmds.entries()) {
      if (entry?.chatId === chatId) {
        if (entry.timer) clearTimeout(entry.timer);
        wb.activeNativeCmds.delete(cmdId);
      }
    }
    destroyBgIframe(chatId);
    destroyChatSlot(chatId);
    if (isNativeBrowser()) {
      postNative({ action: "closeChat", chatId }, chatId);
    }
    wb.chatStates.delete(chatId);
    wb.bgTabsHydratedChats.delete(chatId);
    wb.bgTabsHydratingChats.delete(chatId);
    wb.bgTabsHydrateSeqByChat.delete(chatId);
    deleteNativeUrlsForChat(chatId);
    if (wb.activeChatId === chatId) {
      if (typeof wb.dragCleanup === "function") {
        wb.dragCleanup();
      }
      wb.activeChatId = "";
      hideNativeBrowserImmediately(chatId, { force: true });
      syncHostLayout();
      updateTopbarWorkbenchButton();
    }
  }

  window.AgentWorkbench = {
    init,
    isOpen,
    isOverviewPinned: () => wb.overviewPinned,
    setOverviewPinned,
    openTab: openWorkbenchTab,
    openRoleMessages,
    isViewingRoleMessages,
    isViewingSingleRole,
    flushRoleStream,
    hide: hideWorkbench,
    hideWorkbench,
    close: hideWorkbench,
    suspend: suspendWorkbench,
    toggleForChat: toggleWorkbenchForChat,
    openFile: openFileFromChat,
    openUrl: openUrlFromChat,
    openReview: openReviewFromChat,
    openTerminal: openTerminalFromChat,
    onWorkspaceRendered,
    onChatUpdated,
    onChatRemoved,
    onLiveTick,
    onPreviewServerEvent,
    onResourceUpdatedEvent,
    onBrowserTelemetryEvent,
    onNativeBrowserActivityEvent,
    onBrowserWatchUpdatedEvent,
    onStatusUpdate,
    triggerDesktopSoftLock,
    refreshBrowserWatchUi,
    reconcileNativeBrowserActivity,
    onTerminalEvent,
    handleBrowserCommand,
    syncBackgroundToForeground,
    syncNativeBrowserBounds,
    hideNativeBrowserImmediately,
    getNativeBrowserBounds: () => (wb.nativeVisibleBounds ? { ...wb.nativeVisibleBounds } : null),
    getPrimaryResourceCount,
    _review: {
      formatReviewCommentsForChat,
      formatPlanAnnotationsForChat,
      buildDiffLineRangeLabel,
      buildDiffSnippet,
      isGitApiUnavailableError,
    },
    _devtools: {
      isNetworkEntryFailed,
      getNetworkStatusPresentation,
      getDevtoolsCounts,
      renderDevtoolsListHtml,
      reconcileResourceNetworkLog,
      formatFailedNetworkQuote,
    },
    _automation: {
      getChatState: (chatId) => wb.chatStates.get(chatId) || null,
      getOrCreateChatState,
      getChatSlot: (chatId) => wb.chatSlots.get(chatId) || null,
      getChatSlotCount: () => wb.chatSlots.size,
      getBrowserTabState: (chatId, tabId = "") => {
        const cs = wb.chatStates.get(chatId);
        if (!cs) return null;
        return tabId ? getBrowserTabState(cs, tabId) : getActiveOrPendingBrowserTabState(cs);
      },
      getBrowserTabStates: (chatId) => {
        const cs = wb.chatStates.get(chatId);
        return cs?.browserTabs ? [...cs.browserTabs.values()] : [];
      },
      getBrowserTabPane: (chatId, tabId = "") => getBrowserTabPaneEntry(chatId, tabId),
      getNativeCurrentUrl: (chatId, tabId = "") => wb.nativeCurrentUrlByChat.get(nativeUrlKey(chatId, tabId)) ?? null,
      getNativeCurrentUrlKeys: () => [...wb.nativeCurrentUrlByChat.keys()],
      getBgIframeEntry: (chatId, bgTabId = "") => getBgIframeEntry(chatId, bgTabId),
      getBgIframeCount: () => wb.bgIframes.size,
      ensureBgAutomationHost,
      getOrCreateBgIframe,
      destroyBgIframe,
      findIframeMessageOrigin,
      handleNativeBrowserEvent,
      handleBrowserCommand,
      applyServerForegroundTabsSnapshot,
      hydrateBackgroundTabsIfNeeded,
      onNativeBrowserActivityEvent,
      onBrowserWatchUpdatedEvent,
      refreshBrowserWatchUi,
      refreshBackgroundNoticeUi,
      viewBackgroundTabFromNotice,
      dismissBackgroundNotice,
      syncChatCachedActiveWatches,
      reconcileNativeBrowserActivity,
      getActiveNativeCmdCount: () => wb.activeNativeCmds.size,
      setNativeActivityTimeoutMs: (ms) => {
        wb.nativeActivityTimeoutMs = Math.max(50, Number(ms) || NATIVE_ACTIVITY_STALE_TIMEOUT_MS);
      },
      closeTab,
      openWorkbenchTab,
      syncBackgroundToForeground,
      toggleBackgroundLiveSync,
      syncLiveBackgroundViewIfVisible,
      syncWebBgIframeBounds,
      scheduleNativeBrowserBoundsSync,
      isViewingBackground,
      getDisplayedBrowserSlot,
      getDisplayedBrowserUrl,
      getDisplayedBrowserTitle,
      formatBgPillLabel,
      formatBgPillTitle,
      buildBrowserProxyUrl,
      decodeBrowserProxyUrl,
      isProxiedBrowserSrc,
      buildIframeSrcForUrl,
      normalizeNavUrl,
      onChatRemoved,
      onStatusUpdate,
      triggerDesktopSoftLock,
      getRemoteStreamState: () => ({
        connected: wb.remoteStream.connected,
        everEnabled: wb.remoteStream.everEnabled,
        activeSession: wb.remoteStream.activeSession,
        displayState: { ...wb.remoteStream.displayState },
      }),
      isRemoteNativeStreamActive: (chatId, tabId = "") => {
        const cs = wb.chatStates.get(chatId);
        if (!cs) return false;
        const bt = tabId ? getBrowserTabState(cs, tabId) : getActiveOrPendingBrowserTabState(cs);
        return isRemoteNativeStreamActive(bt);
      },
      resolveRemoteBrowserTarget: (chatId, tabId = "") => {
        const cs = wb.chatStates.get(chatId);
        if (!cs) return null;
        const tab = tabId
          ? cs.tabs.find((t) => t && t.id === tabId && t.kind === "browser") || null
          : getActiveBrowserTab(cs);
        const bt = tab ? getBrowserTabState(cs, tab.id) : getActiveOrPendingBrowserTabState(cs);
        return bt ? resolveRemoteBrowserTarget(cs, tab, bt) : null;
      },
      getRemoteStageForPane: (chatId, tabId = "") => getBrowserTabPaneEntry(chatId, tabId)?.remoteStage || null,
    },
    _test: {
      buildBrowserProxyUrl,
      decodeBrowserProxyUrl,
      isProxiedBrowserSrc,
      buildIframeSrcForUrl,
      looksLikeUrl,
      buildGoogleSearchUrl,
      resolveBrowserInputUrl,
      normalizeNavUrl,
      rectsIntersectWithMargin,
      hasIntersectingElement,
      hasBlockingOverlayOpen,
      isNoisyAutoResourceClient,
      getResourceTier,
      isOverviewWorthyResource,
      getPrimaryChatResources,
      getPrimaryResourceCount,
      pickCompactRecentResources,
      syncChatResourcesToState,
      maybeHealMissingResources,
      renderOverviewInto,
      renderResourcesBody,
    },
    SVG: WB_SVG,
  };
  window.WorkbenchPane = window.AgentWorkbench;
})();
