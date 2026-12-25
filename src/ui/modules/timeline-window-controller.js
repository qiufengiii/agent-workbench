/**
 * Timeline hydration LRU, single-frame read/write scroll coordinator, top load-older
 * sentinel, and lazy deduplicated workLog loader.
 * Exports ESM symbols and mounts onto `window.WorkbenchModules.timelineWindowController`.
 */

function defaultRaf(cb) {
  return typeof globalThis.requestAnimationFrame === "function"
    ? globalThis.requestAnimationFrame(cb)
    : setTimeout(() => cb(Date.now()), 16);
}

function defaultCancelRaf(id) {
  if (typeof globalThis.cancelAnimationFrame === "function") globalThis.cancelAnimationFrame(id);
  else clearTimeout(id);
}

function defaultIsChatBusy(_chatId, chat) {
  if (!chat || typeof chat !== "object") return false;
  if (chat.busy === true || chat.runtime?.busy === true || chat.runtime?.inTurn === true) return true;
  if (!Array.isArray(chat.members)) return false;
  for (let i = 0; i < chat.members.length; i++) {
    const rt = chat.members[i]?.runtime;
    if (rt && (rt.busy === true || rt.inTurn === true)) return true;
  }
  return false;
}

function toggleClassMinimal(node, className, force) {
  if (!node || !className) return false;
  const want = Boolean(force);
  if (node.classList && typeof node.classList.contains === "function") {
    if (node.classList.contains(className) === want) return false;
    if (want) node.classList.add(className);
    else node.classList.remove(className);
    return true;
  }
  const list = String(node.className || "").split(/\s+/).filter(Boolean);
  const idx = list.indexOf(className);
  if (want === (idx >= 0)) return false;
  if (want) list.push(className);
  else list.splice(idx, 1);
  node.className = list.join(" ");
  return true;
}

/**
 * LRU manager for client-hydrated chats. Evicts oldest non-visible, non-busy chats
 * beyond `maxHydrated` by clearing `timeline`/`resources` and setting `_summary = true`.
 */
export class HydratedChatLru {
  constructor({ maxHydrated = 8, getActiveChatId = null, isChatBusy = null, onEvict = null } = {}) {
    this._maxHydrated = Math.max(1, Math.floor(Number(maxHydrated) || 8));
    this._getActiveChatId = typeof getActiveChatId === "function" ? getActiveChatId : null;
    this._isChatBusy = typeof isChatBusy === "function" ? isChatBusy : defaultIsChatBusy;
    this._onEvict = typeof onEvict === "function" ? onEvict : null;
    this._activeChatId = "";
    this._entries = new Map();
  }

  get size() { return this._entries.size; }
  get maxHydrated() { return this._maxHydrated; }
  setMaxHydrated(nextMax) { this._maxHydrated = Math.max(1, Math.floor(Number(nextMax) || 8)); return this.evict(); }
  setActiveChatId(chatId) { this._activeChatId = String(chatId || "").trim(); }
  has(chatId) { const id = String(chatId || "").trim(); return Boolean(id) && this._entries.has(id); }
  getHydratedIds() { return Array.from(this._entries.keys()); }
  remove(chatId) { const id = String(chatId || "").trim(); return Boolean(id) && this._entries.delete(id); }
  clear() { this._entries.clear(); }

  _collectProtectedSet(extraActive) {
    const protectedSet = new Set();
    const add = (val) => {
      if (!val) return;
      if (typeof val === "string") { const clean = val.trim(); if (clean) protectedSet.add(clean); }
      else if (val instanceof Set || Array.isArray(val)) {
        for (const item of val) { const clean = String(item || "").trim(); if (clean) protectedSet.add(clean); }
      }
    };
    add(this._activeChatId);
    if (this._getActiveChatId) add(this._getActiveChatId());
    add(extraActive);
    return protectedSet;
  }

  touch(chatId, chat = null, opts = {}) {
    const id = String(chatId || "").trim();
    if (!id) return [];
    const record = chat && typeof chat === "object" ? chat : (this._entries.get(id) ?? null);
    if (this._entries.has(id)) this._entries.delete(id);
    this._entries.set(id, record);
    return this.evict(opts);
  }

  evict(opts = {}) {
    const evicted = [];
    if (this._entries.size <= this._maxHydrated) return evicted;
    const protectedSet = this._collectProtectedSet(opts?.activeChatId);
    const busyCheck = typeof opts?.isBusy === "function" ? opts.isBusy : this._isChatBusy;

    for (const [id, chat] of Array.from(this._entries.entries())) {
      if (this._entries.size <= this._maxHydrated) break;
      if (protectedSet.has(id) || busyCheck(id, chat)) continue;
      this._entries.delete(id);
      if (chat && typeof chat === "object") {
        if (Array.isArray(chat.timeline)) {
          const prevCount = Number(chat.messageCount || 0);
          chat.messageCount = Math.max(Number.isFinite(prevCount) ? prevCount : 0, chat.timeline.length);
          chat.timeline = [];
        }
        if (Array.isArray(chat.resources)) {
          const prevRes = Number(chat.resourceCount || 0);
          chat.resourceCount = Math.max(Number.isFinite(prevRes) ? prevRes : 0, chat.resources.length);
          chat.resources = [];
        }
        chat._summary = true;
      }
      evicted.push(id);
      try { this._onEvict?.(id, chat); } catch {}
    }
    return evicted;
  }
}

/**
 * Single-frame DOM read/write separator to eliminate forced synchronous layout thrashing.
 */
export class BatchedScrollCoordinator {
  constructor({ requestFrame = defaultRaf, cancelFrame = defaultCancelRaf } = {}) {
    this._requestFrame = typeof requestFrame === "function" ? requestFrame : defaultRaf;
    this._cancelFrame = typeof cancelFrame === "function" ? cancelFrame : defaultCancelRaf;
    this._reads = [];
    this._writes = [];
    this._rafId = null;
    this._flushing = false;
    this._destroyed = false;
    this._frameCount = 0;
  }

  hasPending() { return this._reads.length > 0 || this._writes.length > 0; }
  get frameCount() { return this._frameCount; }

  _schedule() {
    if (this._destroyed || this._rafId !== null || this._flushing) return;
    this._rafId = this._requestFrame(() => { this._rafId = null; this.flush(); });
  }

  read(fn) { if (!this._destroyed && typeof fn === "function") { this._reads.push(fn); this._schedule(); } }
  scheduleRead(fn) { this.read(fn); }
  write(fn) { if (!this._destroyed && typeof fn === "function") { this._writes.push(fn); this._schedule(); } }
  scheduleWrite(fn) { this.write(fn); }

  readRect(el, onRect) {
    if (!el || typeof onRect !== "function") return;
    this.read(() => onRect(typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null));
  }

  updateStickyScroll({ scroller, stickyEl = null, stickyClass = "is-stuck", thresholdPx = 80, followBottom = false, onMetrics = null } = {}) {
    if (!scroller) return;
    const threshold = Math.max(0, Number(thresholdPx) || 0);
    this.read(() => {
      const scrollHeight = Number(scroller.scrollHeight || 0);
      const scrollTop = Number(scroller.scrollTop || 0);
      const clientHeight = Number(scroller.clientHeight || 0);
      const distanceFromBottom = Math.max(0, scrollHeight - (scrollTop + clientHeight));
      const nearBottom = scrollHeight <= clientHeight || distanceFromBottom <= threshold;
      if (typeof onMetrics === "function") onMetrics({ scrollHeight, scrollTop, clientHeight, distanceFromBottom, nearBottom });
      this.write(() => {
        if (stickyEl) toggleClassMinimal(stickyEl, stickyClass, !nearBottom);
        if (followBottom && nearBottom) {
          const target = Math.max(0, scrollHeight - clientHeight);
          if (scroller.scrollTop !== target) scroller.scrollTop = target;
        }
      });
    });
  }

  flush() {
    if (this._destroyed || this._flushing) return;
    if (this._rafId !== null) { this._cancelFrame(this._rafId); this._rafId = null; }
    if (!this.hasPending()) return;
    this._flushing = true;
    this._frameCount += 1;
    try {
      const reads = this._reads.splice(0, this._reads.length);
      for (let i = 0; i < reads.length; i++) { try { reads[i](); } catch {} }
      const writes = this._writes.splice(0, this._writes.length);
      for (let i = 0; i < writes.length; i++) { try { writes[i](); } catch {} }
    } finally {
      this._flushing = false;
    }
    if (this.hasPending()) this._schedule();
  }

  cancel() {
    if (this._rafId !== null) { this._cancelFrame(this._rafId); this._rafId = null; }
    this._reads.length = 0;
    this._writes.length = 0;
  }

  destroy() { this.cancel(); this._destroyed = true; }
}

/**
 * Top IntersectionObserver sentinel that triggers `onLoadMore` near the top of `scroller`.
 */
export function createLoadOlderSentinel({
  scroller,
  onLoadMore,
  sentinelEl = null,
  rootMargin = "160px 0px 0px 0px",
  threshold = 0,
  hasMore = true,
  autoInsert = true,
  fallbackThresholdPx = 160,
  createObserver = null,
  document: explicitDoc = null,
} = {}) {
  if (!scroller) throw new TypeError("createLoadOlderSentinel requires a scroller element");
  if (typeof onLoadMore !== "function") throw new TypeError("createLoadOlderSentinel requires an onLoadMore function");

  const doc = explicitDoc || scroller.ownerDocument || globalThis.document || null;
  let ownsElement = false;
  let element = sentinelEl;
  if (!element && doc && typeof doc.createElement === "function") {
    element = doc.createElement("div");
    element.className = "gc-load-older-sentinel";
    element.setAttribute?.("data-load-older-sentinel", "1");
    element.setAttribute?.("aria-hidden", "true");
    ownsElement = true;
    if (autoInsert) {
      if (scroller.firstChild && typeof scroller.insertBefore === "function") scroller.insertBefore(element, scroller.firstChild);
      else scroller.appendChild?.(element);
    }
  }

  let canLoadMore = Boolean(hasMore);
  let loading = false;
  let destroyed = false;
  let observer = null;
  let scrollFallbackBound = false;

  const trigger = async () => {
    if (destroyed || loading || !canLoadMore) return false;
    loading = true;
    try { await onLoadMore(); return true; }
    finally { loading = false; }
  };

  const onScrollFallback = () => {
    if (!destroyed && !loading && canLoadMore && Number(scroller.scrollTop || 0) <= fallbackThresholdPx) {
      void trigger();
    }
  };

  const observe = () => {
    if (destroyed || observer || scrollFallbackBound || !element) return;
    const factory =
      typeof createObserver === "function"
        ? createObserver
        : typeof globalThis.IntersectionObserver === "function"
          ? (cb, opts) => new globalThis.IntersectionObserver(cb, opts)
          : null;
    if (factory) {
      observer = factory(
        (entries) => {
          if (destroyed || !canLoadMore || loading) return;
          for (let i = 0; i < entries.length; i++) {
            if (entries[i]?.isIntersecting) { void trigger(); break; }
          }
        },
        { root: scroller, rootMargin, threshold },
      );
      observer.observe(element);
    } else if (typeof scroller.addEventListener === "function") {
      scroller.addEventListener("scroll", onScrollFallback, { passive: true });
      scrollFallbackBound = true;
    }
  };

  const disconnect = () => {
    if (observer) { try { observer.disconnect(); } catch {} observer = null; }
    if (scrollFallbackBound && typeof scroller.removeEventListener === "function") {
      scroller.removeEventListener("scroll", onScrollFallback);
      scrollFallbackBound = false;
    }
  };

  observe();
  return {
    element,
    observe,
    disconnect,
    trigger,
    isLoading: () => loading,
    hasMore: () => canLoadMore,
    setLoading(nextLoading) { loading = Boolean(nextLoading); },
    setHasMore(nextHasMore) {
      canLoadMore = Boolean(nextHasMore);
      if (element) toggleClassMinimal(element, "hidden", !canLoadMore);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      disconnect();
      if (ownsElement && element) {
        if (typeof element.remove === "function") element.remove();
        else element.parentNode?.removeChild?.(element);
      }
    },
  };
}

/**
 * Lazy loader & deduplicating LRU cache for collapsed workLogs keyed by `(chatId, msgId)`.
 */
export class WorkLogLazyLoader {
  constructor({ fetchWorkLog, maxEntries = 256 } = {}) {
    if (typeof fetchWorkLog !== "function") throw new TypeError("WorkLogLazyLoader requires a fetchWorkLog function");
    this._fetchWorkLog = fetchWorkLog;
    this._maxEntries = Math.max(1, Math.floor(Number(maxEntries) || 256));
    this._cache = new Map();
    this._inFlight = new Map();
    this._hits = 0;
    this._misses = 0;
    this._deduped = 0;
  }

  _key(chatId, msgId) { return `${String(chatId ?? "").trim()}\u0000${String(msgId ?? "").trim()}`; }

  _touchCache(key, value) {
    if (this._cache.has(key)) this._cache.delete(key);
    this._cache.set(key, value);
    while (this._cache.size > this._maxEntries) {
      const oldest = this._cache.keys().next().value;
      if (oldest === undefined) break;
      this._cache.delete(oldest);
    }
  }

  has(chatId, msgId) { return this._cache.has(this._key(chatId, msgId)); }
  isInFlight(chatId, msgId) { return this._inFlight.has(this._key(chatId, msgId)); }

  getCached(chatId, msgId) {
    const key = this._key(chatId, msgId);
    if (!this._cache.has(key)) return undefined;
    const value = this._cache.get(key);
    this._touchCache(key, value);
    return value;
  }

  load(chatId, msgId, { force = false } = {}) {
    const cid = String(chatId ?? "").trim();
    const mid = String(msgId ?? "").trim();
    const key = this._key(cid, mid);
    if (!force && this._cache.has(key)) {
      this._hits += 1;
      const cached = this._cache.get(key);
      this._touchCache(key, cached);
      return Promise.resolve(cached);
    }
    if (!force && this._inFlight.has(key)) {
      this._deduped += 1;
      return this._inFlight.get(key);
    }
    this._misses += 1;
    let rawPromise;
    try { rawPromise = Promise.resolve(this._fetchWorkLog(cid, mid)); }
    catch (err) { rawPromise = Promise.reject(err); }
    const promise = rawPromise
      .then((result) => { this._touchCache(key, result); return result; })
      .finally(() => { if (this._inFlight.get(key) === promise) this._inFlight.delete(key); });
    this._inFlight.set(key, promise);
    return promise;
  }

  invalidate(chatId, msgId = undefined) {
    const cid = String(chatId ?? "").trim();
    if (msgId !== undefined) {
      const key = this._key(cid, msgId);
      this._cache.delete(key);
      this._inFlight.delete(key);
      return;
    }
    const prefix = `${cid}\u0000`;
    for (const key of Array.from(this._cache.keys())) if (key.startsWith(prefix)) this._cache.delete(key);
    for (const key of Array.from(this._inFlight.keys())) if (key.startsWith(prefix)) this._inFlight.delete(key);
  }

  clear() {
    this._cache.clear();
    this._inFlight.clear();
    this._hits = 0;
    this._misses = 0;
    this._deduped = 0;
  }

  getStats() {
    return {
      cacheSize: this._cache.size,
      inFlightSize: this._inFlight.size,
      hits: this._hits,
      misses: this._misses,
      deduped: this._deduped,
    };
  }
}

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  const exportsObj = { HydratedChatLru, BatchedScrollCoordinator, createLoadOlderSentinel, WorkLogLazyLoader };
  Object.assign(ns, exportsObj);
  ns.timelineWindowController = exportsObj;
}
