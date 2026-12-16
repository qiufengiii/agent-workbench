/* ==========================================================================
   Agent Workbench — Browser Watch Status Banner UI Component
   Calm Monochrome single-line banner docked directly beneath .wb-browser-bar.
   Zero-dependency Vanilla JS (UMD + window.WorkbenchBrowserWatchUI).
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
    window.WorkbenchBrowserWatchUI = api;
  }
  if (root && typeof root === "object" && root !== (typeof window !== "undefined" ? window : null)) {
    root.WorkbenchBrowserWatchUI = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const TERMINAL_STATUSES = new Set([
    "triggered",
    "resumed_manual",
    "resuming_manual",
    "resolved",
    "matched",
    "manual_resumed",
    "resumed",
    "cancelled",
    "canceled",
    "timeout",
    "timed_out",
    "closed",
    "tab_closed",
    "expired",
    "stopped",
    "completed",
    "done",
    "error",
    "failed",
    "ended",
    "removed",
  ]);

  const BG_TAB_ID_RE = /^bg[-_]/i;

  // chatId -> Array<NormalizedWatch>
  const watchesByChat = new Map();
  // `${chatId}::${watchId}` -> "resume" | "cancel"
  const busyByKey = new Map();
  // slotEl -> { chatId, watch, options, renderKey, bound, handler }
  const slotRecords = new WeakMap();

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeChatId(chatId) {
    return String(chatId ?? "").trim();
  }

  function normalizeTarget(raw) {
    const s = String(raw ?? "").trim().toLowerCase();
    if (s === "background" || s === "foreground") return s;
    return "";
  }

  function isTerminalStatus(status) {
    const s = String(status ?? "").trim().toLowerCase();
    return Boolean(s && TERMINAL_STATUSES.has(s));
  }

  function normalizeWatch(raw, fallbackChatId = "") {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id ?? raw.watchId ?? "").trim();
    if (!id) return null;

    const chatId = normalizeChatId(raw.chatId ?? fallbackChatId);
    const tabId = String(raw.tabId ?? "").trim();
    const target = normalizeTarget(raw.target ?? raw.slot);
    const reason = String(raw.reason ?? raw.label ?? raw.summary ?? raw.title ?? raw.message ?? "").trim();
    const status = String(raw.status ?? "watching").trim().toLowerCase() || "watching";

    return {
      ...raw,
      id,
      chatId,
      tabId,
      target,
      reason,
      status,
    };
  }

  function isWatchActive(watch) {
    return Boolean(watch && watch.id && !isTerminalStatus(watch.status));
  }

  function busyKeyOf(chatId, watchId) {
    return `${chatId}::${watchId}`;
  }

  function pruneBusyForChat(chatId, activeList) {
    const prefix = `${chatId}::`;
    const activeIds = new Set(activeList.map((w) => w.id));
    for (const key of busyByKey.keys()) {
      if (!key.startsWith(prefix)) continue;
      const wid = key.slice(prefix.length);
      if (!activeIds.has(wid)) {
        busyByKey.delete(key);
      }
    }
  }

  function getActiveWatches(chatId) {
    const cid = normalizeChatId(chatId);
    if (!cid) return [];
    const list = watchesByChat.get(cid);
    if (!list || !list.length) return [];
    return list.map((w) => ({ ...w }));
  }

  function setWatches(chatId, watches = []) {
    const cid = normalizeChatId(chatId);
    if (!cid) return [];

    const source = Array.isArray(watches) ? watches : [];
    const dedup = new Map();
    for (let i = 0; i < source.length; i++) {
      const norm = normalizeWatch(source[i], cid);
      if (!norm || !isWatchActive(norm)) continue;
      if (dedup.has(norm.id)) dedup.delete(norm.id);
      dedup.set(norm.id, norm);
    }

    const nextList = Array.from(dedup.values());
    if (nextList.length) {
      watchesByChat.set(cid, nextList);
    } else {
      watchesByChat.delete(cid);
    }
    pruneBusyForChat(cid, nextList);
    return nextList.map((w) => ({ ...w }));
  }

  function clearChat(chatId) {
    const cid = normalizeChatId(chatId);
    if (!cid) return;
    watchesByChat.delete(cid);
    const prefix = `${cid}::`;
    for (const key of busyByKey.keys()) {
      if (key.startsWith(prefix)) busyByKey.delete(key);
    }
  }

  function applyEvent(payload) {
    if (!payload || typeof payload !== "object") {
      return {
        chatId: "",
        activeWatches: [],
        shouldBringToFront: false,
        targetWatch: null,
      };
    }

    const phase = String(payload.phase ?? "").trim().toLowerCase();
    const rawWatch = payload.watch && typeof payload.watch === "object" ? payload.watch : null;
    const cid = normalizeChatId(payload.chatId ?? rawWatch?.chatId);
    const normWatch = rawWatch ? normalizeWatch(rawWatch, cid) : null;

    if (cid) {
      if (Array.isArray(payload.activeWatches)) {
        setWatches(cid, payload.activeWatches);
      } else if (normWatch) {
        const cur = watchesByChat.get(cid) ? [...watchesByChat.get(cid)] : [];
        if (isTerminalStatus(phase) || !isWatchActive(normWatch)) {
          const next = cur.filter((w) => w.id !== normWatch.id);
          if (next.length) watchesByChat.set(cid, next);
          else watchesByChat.delete(cid);
          busyByKey.delete(busyKeyOf(cid, normWatch.id));
        } else {
          const idx = cur.findIndex((w) => w.id === normWatch.id);
          if (idx >= 0) cur[idx] = normWatch;
          else cur.push(normWatch);
          watchesByChat.set(cid, cur);
        }
      } else if (phase === "cleared" || phase === "reset") {
        clearChat(cid);
      }
    }

    const activeWatches = getActiveWatches(cid);
    const shouldBringToFront = Boolean(
      phase === "started" &&
        payload.bringToFront !== false &&
        normWatch &&
        (payload.bringToFront === true || rawWatch.bringToFront !== false),
    );

    let targetWatch = null;
    if (normWatch) {
      const matchedActive = activeWatches.find((w) => w.id === normWatch.id);
      targetWatch = matchedActive ? { ...matchedActive } : { ...normWatch };
    }

    return {
      chatId: cid,
      activeWatches,
      shouldBringToFront,
      targetWatch,
    };
  }

  function watchRecency(w) {
    return Math.max(
      Number(w?.updatedAt) || 0,
      Number(w?.startedAt) || 0,
      Number(w?.createdAt) || 0,
    );
  }

  function pickLatest(list) {
    if (!list || !list.length) return null;
    let best = list[0];
    let bestTs = watchRecency(best);
    for (let i = 1; i < list.length; i++) {
      const cur = list[i];
      const ts = watchRecency(cur);
      if (ts >= bestTs) {
        best = cur;
        bestTs = ts;
      }
    }
    return { ...best };
  }

  function isBackgroundWatch(w) {
    return w.target === "background" || (!w.target && BG_TAB_ID_RE.test(w.tabId));
  }

  function isForegroundWatch(w) {
    return w.target === "foreground" || (!w.target && !isBackgroundWatch(w));
  }

  function pickWatchForPane(chatId, opts = {}) {
    const cid = normalizeChatId(chatId);
    if (!cid) return null;
    const list = watchesByChat.get(cid);
    if (!list || !list.length) return null;

    const viewingBackground = Boolean(opts?.viewingBackground);
    const boundBgTabId = String(opts?.boundBgTabId ?? "").trim();
    const foregroundTabId = String(opts?.foregroundTabId ?? "").trim();

    if (viewingBackground) {
      if (boundBgTabId) {
        const exactBg = list.filter((w) => w.tabId === boundBgTabId && w.target !== "foreground");
        if (exactBg.length) return pickLatest(exactBg);
      }
      const genericBg = list.filter((w) => isBackgroundWatch(w) && !w.tabId);
      if (genericBg.length) return pickLatest(genericBg);
      const anyBg = list.filter((w) => isBackgroundWatch(w));
      if (anyBg.length) return pickLatest(anyBg);
      return pickLatest(list);
    }

    if (foregroundTabId) {
      const exactFg = list.filter((w) => w.tabId === foregroundTabId && w.target !== "background");
      if (exactFg.length) return pickLatest(exactFg);
    }
    const genericFg = list.filter((w) => w.target === "foreground" && !w.tabId);
    if (genericFg.length) return pickLatest(genericFg);
    const anyFg = list.filter((w) => isForegroundWatch(w));
    if (anyFg.length) return pickLatest(anyFg);
    return pickLatest(list);
  }

  function buildWatchBannerHtml(watch, options) {
    const norm = normalizeWatch(watch);
    if (!norm) return "";

    const opts = options && typeof options === "object" ? options : {};
    const busy = String(opts.busyAction ?? "").trim().toLowerCase();
    const isBusy = busy === "resume" || busy === "cancel";
    const idEsc = escapeHtml(norm.id);
    const reasonText = norm.reason && norm.reason !== "实时监测中" ? norm.reason : "";
    const fullText = reasonText ? `实时监测中 · ${reasonText}` : "实时监测中";
    const tabId = norm.tabId;

    const resumeLabel = busy === "resume" ? "处理中..." : "我已完成";
    const cancelLabel = busy === "cancel" ? "处理中..." : "取消";
    const disabledAttr = isBusy ? " disabled" : "";

    return (
      `<div class="wb-watch-banner${isBusy ? " is-busy" : ""}" data-wb-watch-id="${idEsc}" role="status" aria-live="polite">` +
      `<div class="wb-watch-main">` +
      `<span class="wb-watch-dot" aria-hidden="true"></span>` +
      `<span class="wb-watch-text" title="${escapeHtml(fullText)}">` +
      `<span class="wb-watch-prefix">实时监测中</span>` +
      (reasonText
        ? `<span class="wb-watch-sep" aria-hidden="true"> · </span><span class="wb-watch-reason">${escapeHtml(reasonText)}</span>`
        : "") +
      `</span>` +
      (tabId ? `<span class="wb-watch-tab" data-wb-watch-tab="${escapeHtml(tabId)}">${escapeHtml(tabId)}</span>` : "") +
      `</div>` +
      `<div class="wb-watch-actions">` +
      `<button type="button" class="wb-watch-btn wb-watch-btn-resume${busy === "resume" ? " is-busy" : ""}" data-wb-watch-resume="${idEsc}"${disabledAttr}>${resumeLabel}</button>` +
      `<button type="button" class="wb-watch-btn wb-watch-btn-cancel${busy === "cancel" ? " is-busy" : ""}" data-wb-watch-cancel="${idEsc}"${disabledAttr}>${cancelLabel}</button>` +
      `</div>` +
      `</div>`
    );
  }

  function findActionButton(slotEl, target) {
    if (!target) return null;
    if (typeof target.closest === "function") {
      const btn = target.closest("[data-wb-watch-resume], [data-wb-watch-cancel]");
      if (btn && (typeof slotEl.contains !== "function" || slotEl.contains(btn))) return btn;
      return null;
    }
    if (
      typeof target.getAttribute === "function" &&
      (target.getAttribute("data-wb-watch-resume") !== null || target.getAttribute("data-wb-watch-cancel") !== null)
    ) {
      return target;
    }
    return null;
  }

  function computeRenderKey(watch, busyAction) {
    return `${watch.id}\u0000${watch.reason}\u0000${watch.tabId}\u0000${watch.status}\u0000${busyAction}`;
  }

  function ensureSlotRecord(slotEl) {
    let rec = slotRecords.get(slotEl);
    if (rec) return rec;

    rec = {
      chatId: "",
      watch: null,
      options: {},
      renderKey: "",
      bound: false,
      handler: null,
    };

    rec.handler = (ev) => {
      const current = slotRecords.get(slotEl);
      if (!current || !current.watch || !current.chatId) return;

      const btn = findActionButton(slotEl, ev?.target);
      if (!btn) return;
      if (btn.disabled) return;

      const resumeId = btn.getAttribute("data-wb-watch-resume");
      const cancelId = btn.getAttribute("data-wb-watch-cancel");
      const action = resumeId !== null ? "resume" : cancelId !== null ? "cancel" : "";
      if (!action) return;

      const watchId = String((action === "resume" ? resumeId : cancelId) || current.watch.id || "").trim();
      if (!watchId) return;

      const cid = current.chatId;
      const bKey = busyKeyOf(cid, watchId);
      if (busyByKey.has(bKey)) return;

      ev?.preventDefault?.();
      ev?.stopPropagation?.();

      const callback =
        action === "resume" ? current.options?.onManualResume : current.options?.onCancel;
      if (typeof callback !== "function") return;

      const watchCopy = { ...current.watch };
      busyByKey.set(bKey, action);
      renderInto(slotEl, cid, current.options);

      const finish = () => {
        busyByKey.delete(bKey);
        const latestRec = slotRecords.get(slotEl);
        if (latestRec && latestRec.chatId === cid) {
          renderInto(slotEl, cid, latestRec.options);
        }
      };

      let result;
      try {
        result = callback(watchCopy, {
          chatId: cid,
          watchId,
          action,
          watch: watchCopy,
        });
      } catch (_err) {
        finish();
        return;
      }

      if (result && typeof result.then === "function") {
        result.then(finish, finish);
      } else {
        finish();
      }
    };

    if (typeof slotEl.addEventListener === "function") {
      slotEl.addEventListener("click", rec.handler);
      rec.bound = true;
    }

    slotRecords.set(slotEl, rec);
    return rec;
  }

  function renderInto(slotEl, chatId, options = {}) {
    if (!slotEl) return null;

    const cid = normalizeChatId(chatId);
    const opts = options && typeof options === "object" ? options : {};
    const rec = ensureSlotRecord(slotEl);
    rec.chatId = cid;
    rec.options = opts;

    const watch = pickWatchForPane(cid, opts);
    if (!watch) {
      rec.watch = null;
      rec.renderKey = "";
      slotEl.classList?.add("hidden");
      if (slotEl.innerHTML !== "") slotEl.innerHTML = "";
      return null;
    }

    const busyAction = busyByKey.get(busyKeyOf(cid, watch.id)) || "";
    const nextKey = computeRenderKey(watch, busyAction);
    const wasHidden = Boolean(slotEl.classList?.contains("hidden"));

    rec.watch = watch;
    slotEl.classList?.remove("hidden");

    if (wasHidden || rec.renderKey !== nextKey || !slotEl.innerHTML) {
      slotEl.innerHTML = buildWatchBannerHtml(watch, { busyAction });
      rec.renderKey = nextKey;
    }

    return { ...watch };
  }

  return {
    setWatches,
    applyEvent,
    getActiveWatches,
    pickWatchForPane,
    buildWatchBannerHtml,
    renderInto,
    clearChat,
    _internal: {
      escapeHtml,
      normalizeWatch,
      isTerminalStatus,
      TERMINAL_STATUSES,
    },
  };
});
