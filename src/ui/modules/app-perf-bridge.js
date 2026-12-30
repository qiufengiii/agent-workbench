/**
 * Frontend performance bridge orchestrating lazy panel bundles, incremental streaming
 * Markdown rendering, tail-window pagination, on-demand workLog loading, batched scroll
 * coordination, idle prefetching, and cursor-based smart reconnect sync.
 *
 * ESM module mounted onto `window.WorkbenchModules.appPerfBridge`.
 */

import { IncrementalStreamMarkdownRenderer } from "./stream-markdown-engine.js";
import {
  BatchedScrollCoordinator,
  HydratedChatLru,
  WorkLogLazyLoader,
  createLoadOlderSentinel,
} from "./timeline-window-controller.js";

export const DEFAULT_TAIL_LIMIT = 50;
export const DEFAULT_IDLE_PREFETCH_GROUPS = Object.freeze(["inbox", "search", "mermaid", "pwa"]);

export const LAZY_GROUP_READY_CHECKS = Object.freeze({
  terminal: (w) => Boolean(w?.WorkbenchTerminalTab && w?.Terminal),
  mermaid: (w) => Boolean(w?.WorkbenchMermaidLite),
  usage: (w) => Boolean(w?.WorkbenchUsageCharts && w?.WorkbenchUsagePanel),
  memory: (w) => Boolean(w?.WorkbenchMemoryPanel),
  automations: (w) => Boolean(w?.WorkbenchAutomationsPanel),
  extensions: (w) => Boolean(w?.WorkbenchExtensionsPanel),
  hooks: (w) => Boolean(w?.WorkbenchHooksPanel),
  inbox: (w) => Boolean(w?.WorkbenchInboxPanel),
  search: (w) => Boolean(w?.WorkbenchGlobalSearch && w?.WorkbenchChatRefPicker),
  browser: (w) => Boolean(w?.WorkbenchBrowserWatchUI && w?.RemoteBrowserStage && w?.WorkbenchLockedUse),
  voice: (w) => Boolean(w?.WorkbenchVoiceInput),
  pwa: (w) => Boolean(w?.WorkbenchPwaPush),
});

function resolveWindow(windowRef) { return windowRef || (typeof window !== "undefined" ? window : globalThis); }
function getDoc(windowRef) { const win = resolveWindow(windowRef); return win?.document || (typeof document !== "undefined" ? document : null); }
function escapeHtmlFallback(str) {
  return String(str ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Inject minimal Calm Monochrome styles for load-older bar/sentinel and stripped workLog hints.
 */
export function injectMinimalPerfStyles(doc = getDoc()) {
  if (!doc?.head || typeof doc.createElement !== "function") return false;
  if (typeof doc.getElementById === "function" && doc.getElementById("wb-perf-bridge-style")) return false;
  const style = doc.createElement("style");
  style.id = "wb-perf-bridge-style";
  style.textContent = [
    ".wb-load-older-bar{display:flex;justify-content:center;padding:8px 0 4px;}",
    ".wb-load-older-btn{appearance:none;background:transparent;border:none;border-radius:6px;padding:4px 10px;font-size:12px;color:var(--text-muted,var(--muted,#8a8f98));cursor:pointer;transition:background-color .15s ease,color .15s ease;}",
    ".wb-load-older-btn:hover:not(:disabled){background:var(--surface-subtle,rgba(127,127,127,.10));color:var(--text,inherit);}",
    ".wb-load-older-btn:disabled{opacity:.55;cursor:default;}",
    ".gc-load-older-sentinel{height:1px;width:100%;pointer-events:none;}",
    ".gc-load-older-sentinel.hidden{display:none;}",
  ].join("\n");
  doc.head.appendChild(style);
  return true;
}

/**
 * Detect whether a DOM container actually holds Mermaid code blocks before loading the bundle.
 */
export function hasMermaidBlocks(rootEl) {
  if (!rootEl) return false;
  if (typeof rootEl.querySelector === "function") {
    if (rootEl.querySelector('pre code.language-mermaid, code.language-mermaid, .mermaid, [data-mermaid], .gc-mermaid-block, .gc-mermaid-pending')) {
      return true;
    }
  }
  const text = String(rootEl.textContent || "");
  return /(?:graph\s+(?:TD|TB|BT|RL|LR)|flowchart\s+(?:TD|TB|BT|RL|LR)|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie\s+title)/i.test(text);
}

/**
 * Schedule non-critical startup work after first paint using requestIdleCallback with fallback.
 */
export function scheduleDeferredTask(fn, { windowRef = null, timeoutMs = 1800, fallbackDelayMs = 200 } = {}) {
  if (typeof fn !== "function") return null;
  const win = resolveWindow(windowRef);
  let cancelled = false;
  let handle = null;
  let usedIdle = false;
  const run = () => {
    handle = null;
    if (!cancelled) fn();
  };
  if (typeof win?.requestIdleCallback === "function") {
    usedIdle = true;
    handle = win.requestIdleCallback(run, { timeout: timeoutMs });
  } else {
    handle = setTimeout(run, fallbackDelayMs);
    handle?.unref?.();
  }
  return () => {
    cancelled = true;
    if (handle === null) return;
    if (usedIdle && typeof win?.cancelIdleCallback === "function") win.cancelIdleCallback(handle);
    else clearTimeout(handle);
    handle = null;
  };
}

/**
 * Compute a compact signature of sidebar-relevant status fields so renderStatus() can skip
 * redundant renderSidebar() calls when only pool/log/metrics fields changed.
 */
export function computeSidebarStatusSig(status) {
  if (!status || typeof status !== "object") return "";
  const ib = status.inbox && typeof status.inbox === "object" ? `${status.inbox.total ?? ""}:${status.inbox.pendingCount ?? ""}:${status.inbox.unread ?? ""}:${status.inbox.actionable ?? ""}` : "";
  const acc = status.account || {}, rt = status.runtime || {};
  return [
    status.running ? 1 : 0, status.connected ? 1 : 0, status.paused ? 1 : 0, status.lastError ? 1 : 0,
    acc.myUserId || "", acc.myDisplayName || "", rt.mode || "", rt.port || "",
    status.channelCapabilities?.hostRestart ? 1 : 0, status.capabilities?.hostRestart ? 1 : 0,
    status.lockedUse?.active ? 1 : 0, ib, status.pluginUi ? JSON.stringify(status.pluginUi) : "",
  ].join("|");
}

/**
 * Prepend an older tail-window response into chat.timeline with strict ID deduplication.
 */
export function mergeOlderTimelineWindow(chat, payload) {
  if (!chat || typeof chat !== "object") {
    return { addedCount: 0, hasMoreBefore: false, nextBeforeId: "" };
  }
  const incoming = Array.isArray(payload?.chat?.timeline)
    ? payload.chat.timeline
    : Array.isArray(payload?.timeline)
      ? payload.timeline
      : [];
  const meta = payload?.chat?.timelineMeta || payload?.timelineMeta || null;
  const current = Array.isArray(chat.timeline) ? chat.timeline : [];
  const seen = new Set();
  for (let i = 0; i < current.length; i++) {
    const id = current[i]?.id;
    if (id !== undefined && id !== null && id !== "") seen.add(String(id));
  }

  const prepended = [];
  for (let i = 0; i < incoming.length; i++) {
    const msg = incoming[i];
    if (!msg) continue;
    const id = msg.id !== undefined && msg.id !== null && msg.id !== "" ? String(msg.id) : "";
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    prepended.push(msg);
  }
  if (prepended.length > 0) {
    chat.timeline = prepended.concat(current);
  }

  const totalCount = Number.isFinite(Number(meta?.totalCount))
    ? Math.max(Number(meta.totalCount), chat.timeline.length)
    : Math.max(Number(chat.timelineMeta?.totalCount || 0), chat.timeline.length);
  const hasMoreBefore = meta ? Boolean(meta.hasMoreBefore) : false;
  const nextBeforeId = hasMoreBefore
    ? String(meta?.nextBeforeId || chat.timeline[0]?.id || "")
    : "";
  chat.timelineMeta = {
    totalCount,
    returnedCount: chat.timeline.length,
    startIndex: Number.isFinite(Number(meta?.startIndex)) ? Math.max(0, Number(meta.startIndex)) : 0,
    endIndex: Number.isFinite(Number(meta?.endIndex)) ? Math.max(0, Number(meta.endIndex)) : chat.timeline.length,
    hasMoreBefore,
    nextBeforeId,
    workLogStripped: Boolean(meta?.workLogStripped || chat.timelineMeta?.workLogStripped),
  };
  return { addedCount: prepended.length, hasMoreBefore, nextBeforeId };
}

/**
 * Execute a DOM prepend mutation while preserving the user's viewport anchor exactly.
 */
export function preserveScrollAnchor(scroller, mutateFn) {
  if (!scroller || typeof mutateFn !== "function") return typeof mutateFn === "function" ? mutateFn() : undefined;
  const prevHeight = Number(scroller.scrollHeight || 0), prevTop = Number(scroller.scrollTop || 0);
  const result = mutateFn();
  const delta = Number(scroller.scrollHeight || 0) - prevHeight;
  if (delta !== 0) scroller.scrollTop = Math.max(0, prevTop + delta);
  return result;
}

/**
 * Build a per-(chatId, memberId) incremental streaming Markdown adapter that keeps
 * active streaming prefixes out of `_mdLru`.
 */
export function createStreamMarkdownBridge({ RendererCtor = IncrementalStreamMarkdownRenderer } = {}) {
  const sessions = new Map(); // `${chatId}\0${memberId}` -> { renderer, container, chatId }
  const keyOf = (chatId, memberId) => `${String(chatId || "")}\u0000${String(memberId || "")}`;

  function renderInto(chatId, memberId, container, text, { renderMarkdownFn, isFinal = false } = {}) {
    if (!container || typeof renderMarkdownFn !== "function") return null;
    const key = keyOf(chatId, memberId);
    const prev = sessions.get(key);
    let rec = prev;
    if (!rec || rec.container !== container) {
      prev?.renderer?.reset?.();
      rec = { renderer: null, container, chatId: String(chatId || ""), bypassCacheActive: !isFinal };
      rec.renderer = new RendererCtor({
        container,
        renderBlockHtml: (blockText, opts) => {
          // Read live session flag so finalize() caches blocks cleanly instead of capturing first-frame !isFinal.
          const bypassCache = rec.bypassCacheActive || opts?.isTail === true || opts?.bypassCache === true;
          return renderMarkdownFn(blockText, { bypassCache, ...(rec.chatId ? { chatId: rec.chatId } : {}) });
        },
      });
      sessions.set(key, rec);
    } else {
      rec.bypassCacheActive = !isFinal;
    }
    return isFinal ? rec.renderer.finalize(text) : rec.renderer.update(text);
  }

  function clearMember(chatId, memberId) {
    const key = keyOf(chatId, memberId);
    const rec = sessions.get(key);
    if (!rec) return false;
    rec.renderer?.reset?.();
    return sessions.delete(key);
  }

  function clearChat(chatId) {
    const cid = String(chatId || ""); let cleared = 0;
    for (const [k, rec] of Array.from(sessions.entries())) { if (rec.chatId === cid) { rec.renderer?.reset?.(); sessions.delete(k); cleared += 1; } }
    return cleared;
  }
  function clearAll() { for (const rec of sessions.values()) rec.renderer?.reset?.(); sessions.clear(); }
  return {
    renderInto, clearMember, clearChat, clearAll, size: () => sessions.size,
    getStats: () => {
      let reparsedBlocks = 0, fullRebuilds = 0;
      for (const rec of sessions.values()) {
        const s = rec.renderer?.getStats?.();
        if (s) { reparsedBlocks += Number(s.reparsedBlocks || 0); fullRebuilds += Number(s.fullRebuilds || 0); }
      }
      return { activeSessions: sessions.size, reparsedBlocks, fullRebuilds };
    },
  };
}

/**
 * Create a smart reconnect sync helper that queries `/api/sync/changes` before
 * falling back to full summary + active tail-window hydration.
 */
export function createSmartReconnectSync({ apiFn, getCursor = null, setCursor = null } = {}) {
  let cursor = { baseVersion: "", changeSequence: 0 };
  const readCursor = () => (typeof getCursor === "function" ? getCursor() || cursor : cursor);
  const writeCursor = (next) => {
    if (!next || typeof next !== "object") return;
    cursor = {
      baseVersion: String(next.baseVersion ?? cursor.baseVersion ?? ""),
      changeSequence: Number.isFinite(Number(next.changeSequence)) ? Number(next.changeSequence) : cursor.changeSequence,
    };
    setCursor?.(cursor);
  };

  async function check({ force = false } = {}) {
    if (typeof apiFn !== "function") return { mode: "full", changes: [], reset: true };
    const cur = readCursor();
    if (force && !cur.baseVersion) return { mode: "full", changes: [], reset: true };
    const params = new URLSearchParams();
    if (cur.baseVersion) params.set("baseVersion", cur.baseVersion);
    if (cur.changeSequence > 0 || cur.baseVersion) params.set("since", String(cur.changeSequence || 0));
    const qs = params.toString();
    try {
      const res = await apiFn(`/api/sync/changes${qs ? `?${qs}` : ""}`);
      if (!res || res.ok === false) return { mode: "full", changes: [], reset: true };
      if (res.baseVersion !== undefined || res.changeSequence !== undefined) {
        writeCursor({ baseVersion: res.baseVersion, changeSequence: res.changeSequence ?? res.sequence });
      }
      if (res.reset === true) return { mode: "full", changes: [], reset: true, cursor: readCursor() };
      const changes = Array.isArray(res.changes) ? res.changes : [];
      if (changes.length === 0 && cur.baseVersion) {
        return { mode: "noop", changes: [], reset: false, cursor: readCursor() };
      }
      if (!cur.baseVersion) return { mode: "full", changes, reset: false, cursor: readCursor() };
      return { mode: "delta", changes, reset: false, cursor: readCursor() };
    } catch {
      return { mode: "full", changes: [], reset: true };
    }
  }

  return {
    check,
    getCursor: readCursor,
    setCursor: writeCursor,
    resetCursor() {
      cursor = { baseVersion: "", changeSequence: 0 };
      setCursor?.(cursor);
    },
  };
}

/**
 * Create the unified app performance bridge instance attached to `window.WorkbenchModules.appPerfBridge`.
 */
export function createAppPerfBridge({
  windowRef = null,
  maxHydrated = 8,
  getActiveChatId = null,
  isChatBusy = null,
  apiFn = null,
} = {}) {
  const win = resolveWindow(windowRef);
  const groupInits = new Map(); // group -> Set<fn>
  const groupInitDone = new WeakSet();
  const groupInFlight = new Map();
  let apiRef = typeof apiFn === "function" ? apiFn : null;

  const streamMarkdown = createStreamMarkdownBridge();
  const hydratedLru = new HydratedChatLru({ maxHydrated, getActiveChatId, isChatBusy });
  const scrollCoordinator = new BatchedScrollCoordinator();
  const smartSync = createSmartReconnectSync({ apiFn: (url, opts) => (apiRef ? apiRef(url, opts) : Promise.reject(new Error("api unavailable"))) });
  const workLogLoader = new WorkLogLazyLoader({
    fetchWorkLog: async (chatId, msgId) => {
      if (!apiRef) throw new Error("api unavailable");
      const res = await apiRef(`/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msgId)}/worklog`);
      if (!res || !Array.isArray(res.workLog)) {
        throw new Error(res?.error || "无效的 workLog 响应");
      }
      return res.workLog;
    },
  });

  function isGroupReady(group) {
    const checker = LAZY_GROUP_READY_CHECKS[group];
    if (typeof checker === "function") {
      try { return Boolean(checker(win)); } catch { return false; }
    }
    return Boolean(win?.WorkbenchLazyLoader?.isLoaded?.(group));
  }

  function runGroupInits(group) {
    const fns = groupInits.get(group);
    if (!fns || fns.size === 0) return;
    for (const fn of fns) {
      if (groupInitDone.has(fn)) continue;
      groupInitDone.add(fn);
      try { fn(); } catch (err) { console.warn?.(`[app-perf-bridge] init(${group}) failed:`, err); }
    }
  }

  function registerGroupInit(group, fn) {
    const g = String(group || "").trim();
    if (!g || typeof fn !== "function") return;
    if (!groupInits.has(g)) groupInits.set(g, new Set());
    groupInits.get(g).add(fn);
    if (isGroupReady(g)) runGroupInits(g);
  }

  function ensureLazyGroup(group) {
    const g = String(group || "").trim();
    if (!g) return Promise.resolve({ group: "", loaded: false, unavailable: true });
    if (isGroupReady(g)) {
      runGroupInits(g);
      return Promise.resolve({ group: g, loaded: true, cached: true });
    }
    const existing = groupInFlight.get(g);
    if (existing) return existing;
    const loader = win?.WorkbenchLazyLoader;
    if (!loader || typeof loader.ensure !== "function") {
      return Promise.resolve({ group: g, loaded: false, unavailable: true });
    }
    const p = Promise.resolve()
      .then(() => loader.ensure(g))
      .then((res) => {
        runGroupInits(g);
        return res || { group: g, loaded: true, cached: false };
      })
      .catch((err) => {
        console.warn?.(`[app-perf-bridge] lazy group "${g}" failed:`, err?.message || err);
        return { group: g, loaded: false, error: err };
      })
      .finally(() => {
        if (groupInFlight.get(g) === p) groupInFlight.delete(g);
      });
    groupInFlight.set(g, p);
    return p;
  }

  function scheduleIdlePrefetch({ groups = DEFAULT_IDLE_PREFETCH_GROUPS, delayMs = 1500 } = {}) {
    const nav = win?.navigator;
    if (nav?.connection?.saveData) return { scheduled: false, reason: "save_data", groups: [] };
    if (typeof win?.WorkbenchLazyLoader?.prefetchIdle === "function") {
      return win.WorkbenchLazyLoader.prefetchIdle(groups, { delayMs });
    }
    return { scheduled: false, reason: "no_loader", groups: [] };
  }

  function renderLoadOlderBarHtml(chat, { loading = false, esc = escapeHtmlFallback } = {}) {
    const meta = chat?.timelineMeta;
    if (!meta?.hasMoreBefore) return "";
    const label = loading ? "正在加载更早消息..." : "加载更早消息";
    return `<div class="wb-load-older-bar" data-load-older-bar="1"><button type="button" class="wb-load-older-btn" data-load-older-btn="${esc(chat.id)}"${loading ? " disabled" : ""}>${label}</button></div>`;
  }

  function renderStrippedWorkLogHtml(item, groupId, { esc = escapeHtmlFallback, chevronSvg = "", flat = false } = {}) {
    if (!item?.hasWorkLog || item.workLogCount === 0 || (Array.isArray(item.workLog) && item.workLog.length > 0)) return "";
    const count = Number(item.workLogCount || 0);
    const preview = String(item.workLogPreview || (count > 0 ? `已执行 ${count} 步操作` : "查看执行记录")).trim();
    const cls = `worklog-group collapsed`;
    return `<div class="${cls}" data-wl-group="${esc(groupId)}" data-wl-stripped="1"${flat ? ' data-wl-flat="1"' : ""}><button type="button" class="worklog-summary-btn${flat ? " is-flat" : ""}" data-toggle-workgroup="${esc(groupId)}" aria-expanded="false" title="${esc(preview)}"><span class="worklog-summary-text">${esc(preview)}</span>${chevronSvg}</button><div class="worklog-entries" data-wl-group-lazy="${esc(groupId)}"></div></div>`;
  }

  async function loadWorkLogIntoChat(chat, msgId) {
    if (!chat?.id || !msgId) return null;
    const entries = await workLogLoader.load(chat.id, msgId);
    const msg = (Array.isArray(chat.timeline) ? chat.timeline : []).find((m) => m && String(m.id || "") === String(msgId));
    if (msg) msg.workLog = entries;
    return entries;
  }

  async function fetchChatWindowForJump({ chat: initialChat, targetId, targetMsgId = "", apiFn, isStale = () => false } = {}) {
    const api = apiFn || apiRef;
    if (!api || !targetId) return { chat: initialChat || null, changed: false, stale: false };
    const enc = encodeURIComponent(targetId);
    const hasMsg = (c) => !targetMsgId || (Array.isArray(c?.timeline) && c.timeline.some((m) => m && m.id === targetMsgId));
    const adopt = (res) => {
      if (!res?.chat) return null;
      if (res.timelineMeta && !res.chat.timelineMeta) res.chat.timelineMeta = res.timelineMeta;
      hydratedLru.touch(targetId, res.chat);
      return res.chat;
    };
    let chat = initialChat || null, changed = false;
    if (!chat || chat._summary) {
      const res = await api(`/api/chats/${enc}?tail=${DEFAULT_TAIL_LIMIT}&includeWorkLog=0`);
      if (isStale()) return { chat, changed: false, stale: true };
      const next = adopt(res);
      if (next) { chat = next; changed = true; }
    }
    if (chat && !hasMsg(chat) && chat.timelineMeta?.hasMoreBefore !== false) {
      const beforeId = String(chat.timelineMeta?.nextBeforeId || chat.timeline?.[0]?.id || "").trim();
      const total = Number(chat.timelineMeta?.totalCount || chat.messageCount || 0);
      const loaded = Array.isArray(chat.timeline) ? chat.timeline.length : 0;
      const fullTail = total > 0 ? Math.max(DEFAULT_TAIL_LIMIT, total + 100) : 10000;
      const url = beforeId
        ? `/api/chats/${enc}?tail=${total > loaded ? total - loaded + 100 : 10000}&beforeId=${encodeURIComponent(beforeId)}&includeWorkLog=0`
        : `/api/chats/${enc}?tail=${fullTail}&includeWorkLog=0`;
      const res = await api(url);
      if (isStale()) return { chat, changed: false, stale: true };
      const incoming = Array.isArray(res?.chat?.timeline) ? res.chat.timeline : [];
      if (beforeId && incoming.length > 0) {
        if (mergeOlderTimelineWindow(chat, res).addedCount > 0) changed = true;
      } else {
        const next = beforeId ? adopt(await api(`/api/chats/${enc}?tail=${fullTail}&includeWorkLog=0`)) : adopt(res);
        if (isStale()) return { chat, changed: false, stale: true };
        if (next) { chat = next; changed = true; }
      }
    }
    return { chat, changed, stale: false };
  }

  function attachLoadOlder({ scroller, chatId, hasMore, onLoadOlder, fallbackThresholdPx = 160 } = {}) {
    if (!scroller || typeof onLoadOlder !== "function") return null;
    injectMinimalPerfStyles(scroller.ownerDocument || getDoc(win));
    return createLoadOlderSentinel({
      scroller,
      hasMore: Boolean(hasMore),
      fallbackThresholdPx,
      onLoadMore: () => onLoadOlder(chatId),
    });
  }

  return {
    DEFAULT_TAIL_LIMIT,
    streamMarkdown,
    hydratedLru,
    scrollCoordinator,
    smartSync,
    workLogLoader,
    setApiFn(fn) { if (typeof fn === "function") apiRef = fn; },
    isGroupReady,
    registerGroupInit,
    ensureLazyGroup,
    scheduleIdlePrefetch,
    hasMermaidBlocks,
    scheduleDeferredTask: (fn, opts) => scheduleDeferredTask(fn, { windowRef: win, ...opts }),
    computeSidebarStatusSig,
    mergeOlderTimelineWindow,
    preserveScrollAnchor,
    injectMinimalPerfStyles: (doc) => injectMinimalPerfStyles(doc || getDoc(win)),
    renderLoadOlderBarHtml,
    renderStrippedWorkLogHtml,
    loadWorkLogIntoChat,
    fetchChatWindowForJump,
    attachLoadOlder,
    renderStreamingMarkdown: (chatId, memberId, container, text, opts) =>
      streamMarkdown.renderInto(chatId, memberId, container, text, opts),
  };
}

export const appPerfBridge = createAppPerfBridge();

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  ns.appPerfBridge = appPerfBridge;
  ns.createAppPerfBridge = createAppPerfBridge;
  ns.DEFAULT_TAIL_LIMIT = DEFAULT_TAIL_LIMIT;
}
