/**
 * Zero-build native ESM timeline virtualizer and O(log N) virtual window algorithm.
 *
 * - `computeVirtualWindow`: pure prefix-sum + binary search O(log N) range calculation.
 * - `TimelineVirtualizer`:
 *   * `<= threshold` (default 40): direct Keyed DOM incremental mounting
 *     (append single node, update single node in place, 0 full innerHTML rewrites).
 *   * `> threshold`: automatic viewport virtualization with top/bottom spacers,
 *     ResizeObserver real height write-back, and smart bottom-sticky anchoring.
 */

import { patchKeyedList, setStyleIfChanged } from "./dom-patcher.js";

function defaultRaf(cb) {
  if (typeof globalThis.requestAnimationFrame === "function") {
    return globalThis.requestAnimationFrame(cb);
  }
  return setTimeout(() => cb(Date.now()), 16);
}

function defaultCancelRaf(id) {
  if (typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(id);
    return;
  }
  clearTimeout(id);
}

function isNearBottom(scroller, thresholdPx = 80) {
  if (!scroller) return true;
  const scrollHeight = Number(scroller.scrollHeight || 0);
  const clientHeight = Number(scroller.clientHeight || 0);
  const scrollTop = Number(scroller.scrollTop || 0);
  if (scrollHeight <= clientHeight) return true;
  return scrollHeight - (scrollTop + clientHeight) <= Math.max(0, Number(thresholdPx) || 0);
}

/**
 * Build cumulative height prefix sums (`length = itemCount + 1`, `prefix[0] = 0`).
 *
 * @param {number} itemCount
 * @param {Array<number>|Float64Array|Map<number, number>|((index: number) => number)|null|undefined} heights
 * @param {number} [defaultItemHeight=140]
 * @returns {Float64Array}
 */
export function buildPrefixSums(itemCount, heights, defaultItemHeight = 140) {
  const count = Math.max(0, Math.floor(Number(itemCount) || 0));
  const fallback = Number.isFinite(Number(defaultItemHeight)) && Number(defaultItemHeight) > 0
    ? Number(defaultItemHeight)
    : 140;
  const prefix = new Float64Array(count + 1);
  if (count === 0) return prefix;

  const isFn = typeof heights === "function";
  const isMap = heights instanceof Map;
  const isArrayLike = !isFn && !isMap && heights && typeof heights.length === "number";

  let acc = 0;
  for (let i = 0; i < count; i++) {
    let raw;
    if (isFn) raw = heights(i);
    else if (isMap) raw = heights.get(i);
    else if (isArrayLike) raw = heights[i];
    const h = Number(raw);
    acc += Number.isFinite(h) && h > 0 ? h : fallback;
    prefix[i + 1] = acc;
  }
  return prefix;
}

/**
 * Binary search O(log N) for the first item index whose bottom edge exceeds `offset`
 * (i.e. `prefix[i] <= offset < prefix[i + 1]`, clamped to `[0, count - 1]`).
 *
 * @param {Float64Array|Array<number>} prefix
 * @param {number} offset
 * @returns {number}
 */
export function findIndexAtOffset(prefix, offset) {
  const count = prefix.length - 1;
  if (count <= 0) return 0;
  if (offset <= 0) return 0;
  if (offset >= prefix[count]) return count - 1;

  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefix[mid + 1] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Binary search O(log N) for the last item index whose top edge is strictly below `limit`
 * (i.e. largest `i` with `prefix[i] < limit`).
 */
function findLastIndexBefore(prefix, limit) {
  const count = prefix.length - 1;
  if (count <= 0) return -1;
  if (limit <= 0) return 0;
  if (limit >= prefix[count]) return count - 1;

  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (prefix[mid] < limit) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/**
 * Pure O(log N) virtual viewport calculation using cumulative prefix sums + binary search.
 *
 * `startIndex` and `endIndex` are inclusive (`endIndex === -1` when `itemCount === 0`).
 * Pixel invariant: `topSpacerPx + sum(heights[startIndex..endIndex]) + bottomSpacerPx === totalHeight`.
 *
 * @param {{
 *   itemCount: number,
 *   heights?: Array<number>|Float64Array|Map<number, number>|((index: number) => number),
 *   prefixSums?: Float64Array|Array<number>,
 *   scrollTop: number,
 *   viewportHeight: number,
 *   overscan?: number,
 *   defaultItemHeight?: number,
 * }} params
 * @returns {{
 *   startIndex: number,
 *   endIndex: number,
 *   topSpacerPx: number,
 *   bottomSpacerPx: number,
 *   totalHeight: number,
 * }}
 */
export function computeVirtualWindow({
  itemCount = 0,
  heights = null,
  prefixSums = null,
  scrollTop = 0,
  viewportHeight = 600,
  overscan = 6,
  defaultItemHeight = 140,
} = {}) {
  const count = Math.max(0, Math.floor(Number(itemCount) || 0));
  if (count === 0) {
    return {
      startIndex: 0,
      endIndex: -1,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeight: 0,
    };
  }

  const prefix =
    prefixSums && prefixSums.length === count + 1
      ? prefixSums
      : buildPrefixSums(count, heights, defaultItemHeight);

  const totalHeight = prefix[count];
  const rawScrollTop = Number(scrollTop);
  const clampedScrollTop = Number.isFinite(rawScrollTop)
    ? Math.max(0, Math.min(totalHeight, rawScrollTop))
    : 0;
  const safeViewport = Math.max(0, Number.isFinite(Number(viewportHeight)) ? Number(viewportHeight) : 0);
  const safeOverscan = Math.max(0, Math.floor(Number.isFinite(Number(overscan)) ? Number(overscan) : 6));

  const rawStart = findIndexAtOffset(prefix, clampedScrollTop);
  const viewBottom = clampedScrollTop + safeViewport;
  const rawEnd =
    safeViewport <= 0
      ? rawStart
      : Math.max(rawStart, findLastIndexBefore(prefix, viewBottom));

  const startIndex = Math.max(0, rawStart - safeOverscan);
  const endIndex = Math.min(count - 1, rawEnd + safeOverscan);
  const topSpacerPx = prefix[startIndex];
  const bottomSpacerPx = Math.max(0, totalHeight - prefix[endIndex + 1]);

  return {
    startIndex,
    endIndex,
    topSpacerPx,
    bottomSpacerPx,
    totalHeight,
  };
}

export class TimelineVirtualizer {
  /**
   * @param {HTMLElement} container Host container where virtualized timeline items render
   * @param {object} options
   */
  constructor(container, options = {}) {
    if (!container) {
      throw new Error("TimelineVirtualizer requires a container element");
    }
    if (typeof options.getKey !== "function" || typeof options.createNode !== "function") {
      throw new Error("TimelineVirtualizer requires options.getKey and options.createNode");
    }

    this.container = container;
    this.scrollContainer = options.scrollContainer || container;
    this.threshold =
      Number.isFinite(Number(options.threshold)) && Number(options.threshold) >= 0
        ? Math.floor(Number(options.threshold))
        : 40;
    this.overscan =
      Number.isFinite(Number(options.overscan)) && Number(options.overscan) >= 0
        ? Math.floor(Number(options.overscan))
        : 6;
    this.defaultItemHeight =
      Number.isFinite(Number(options.defaultItemHeight)) && Number(options.defaultItemHeight) > 0
        ? Number(options.defaultItemHeight)
        : 140;
    this.scrollThresholdPx =
      Number.isFinite(Number(options.scrollThresholdPx)) && Number(options.scrollThresholdPx) >= 0
        ? Number(options.scrollThresholdPx)
        : 80;
    this.getKey = options.getKey;
    this.createNode = options.createNode;
    this.updateNode = typeof options.updateNode === "function" ? options.updateNode : null;
    this.getItemHeight = typeof options.getItemHeight === "function" ? options.getItemHeight : null;
    this.isScrollSuppressedFn =
      typeof options.isScrollSuppressedFn === "function" ? options.isScrollSuppressedFn : null;
    this.keyAttr = String(options.keyAttr || "data-msg-key");

    this._raf = typeof options.raf === "function" ? options.raf : defaultRaf;
    this._cancelRaf = typeof options.cancelRaf === "function" ? options.cancelRaf : defaultCancelRaf;
    this._doc = options.documentRef || container.ownerDocument || (typeof document !== "undefined" ? document : null);
    this._ResizeObserverCtor =
      options.ResizeObserverCtor !== undefined
        ? options.ResizeObserverCtor
        : typeof globalThis.ResizeObserver === "function"
          ? globalThis.ResizeObserver
          : null;

    this._items = [];
    /** @type {Map<string, number>} */
    this._keyToIndex = new Map();
    /** @type {Map<string, number>} */
    this._measuredHeights = new Map();
    /** @type {Map<string, HTMLElement>} */
    this._mountedNodes = new Map();
    /** @type {WeakMap<HTMLElement, string>} */
    this._nodeToKey = new WeakMap();
    /** @type {Float64Array|null} */
    this._prefixSums = null;

    this._mode = "direct";
    this._window = {
      startIndex: 0,
      endIndex: -1,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeight: 0,
    };
    this._pinnedToBottom = true;
    this._scrollRafId = null;
    /** @type {Map<string, number>} */
    this._pendingResizeUpdates = new Map();
    this._resizeFlushTimer = null;
    this._destroyed = false;

    this._topSpacerEl = null;
    this._itemsHostEl = null;
    this._bottomSpacerEl = null;
    this._resizeObserver = null;

    this._initDomShell();
    this._initResizeObserver();

    this._handleScroll = () => {
      if (this._destroyed) return;
      this._pinnedToBottom = isNearBottom(this.scrollContainer, this.scrollThresholdPx);
      if (this._mode !== "virtual") return;
      if (this._scrollRafId !== null) return;
      this._scrollRafId = this._raf(() => {
        this._scrollRafId = null;
        this.onScroll({ immediate: true });
      });
    };

    if (this.scrollContainer && typeof this.scrollContainer.addEventListener === "function") {
      this.scrollContainer.addEventListener("scroll", this._handleScroll, { passive: true });
    }
  }

  _initDomShell() {
    const doc = this._doc;
    if (!doc || typeof doc.createElement !== "function") {
      throw new Error("TimelineVirtualizer requires a DOM document (or options.documentRef)");
    }

    const topSpacer = doc.createElement("div");
    topSpacer.className = "tv-spacer tv-spacer-top";
    topSpacer.setAttribute("data-virtual-spacer", "top");
    if (topSpacer.style) topSpacer.style.height = "0px";

    const itemsHost = doc.createElement("div");
    itemsHost.className = "tv-items";
    itemsHost.setAttribute("data-virtual-items", "true");

    const bottomSpacer = doc.createElement("div");
    bottomSpacer.className = "tv-spacer tv-spacer-bottom";
    bottomSpacer.setAttribute("data-virtual-spacer", "bottom");
    if (bottomSpacer.style) bottomSpacer.style.height = "0px";

    this.container.appendChild(topSpacer);
    this.container.appendChild(itemsHost);
    this.container.appendChild(bottomSpacer);

    this._topSpacerEl = topSpacer;
    this._itemsHostEl = itemsHost;
    this._bottomSpacerEl = bottomSpacer;
  }

  _initResizeObserver() {
    if (typeof this._ResizeObserverCtor !== "function") return;
    this._resizeObserver = new this._ResizeObserverCtor((entries) => {
      if (this._destroyed || !Array.isArray(entries) || entries.length === 0) return;
      let queued = false;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const target = entry?.target;
        if (!target) continue;
        const key =
          this._nodeToKey.get(target) ||
          (typeof target.getAttribute === "function" ? target.getAttribute(this.keyAttr) : null);
        if (!key) continue;
        const measured =
          Number(entry?.borderBoxSize?.[0]?.blockSize) ||
          Number(entry?.contentRect?.height) ||
          Number(target.offsetHeight || 0);
        if (Number.isFinite(measured) && measured > 0) {
          this._pendingResizeUpdates.set(key, measured);
          queued = true;
        }
      }
      if (queued) {
        this._scheduleResizeFlush();
      }
    });
  }

  _scheduleResizeFlush() {
    if (this._destroyed || this._resizeFlushTimer !== null) return;
    this._resizeFlushTimer = setTimeout(() => {
      this._resizeFlushTimer = null;
      this._flushPendingResizeUpdates();
    }, 0);
  }

  _flushPendingResizeUpdates() {
    if (this._destroyed || this._pendingResizeUpdates.size === 0) {
      this._pendingResizeUpdates.clear();
      return false;
    }
    const updates = [];
    for (const [key, height] of this._pendingResizeUpdates.entries()) {
      updates.push({ key, height });
    }
    this._pendingResizeUpdates.clear();
    return this._applyMeasuredHeights(updates);
  }

  _observeNode(node, key) {
    this._mountedNodes.set(key, node);
    this._nodeToKey.set(node, key);
    if (this._resizeObserver && typeof this._resizeObserver.observe === "function") {
      this._resizeObserver.observe(node);
    }
  }

  _unobserveNode(node, key) {
    this._mountedNodes.delete(key);
    if (this._resizeObserver && typeof this._resizeObserver.unobserve === "function") {
      this._resizeObserver.unobserve(node);
    }
  }

  _resolveItemHeight(index) {
    const item = this._items[index];
    if (!item) return this.defaultItemHeight;
    const key = String(this.getKey(item, index));
    const measured = this._measuredHeights.get(key);
    if (Number.isFinite(measured) && measured > 0) return measured;
    if (this.getItemHeight) {
      const est = Number(this.getItemHeight(item, index));
      if (Number.isFinite(est) && est > 0) return est;
    }
    return this.defaultItemHeight;
  }

  _rebuildIndexAndPrefix() {
    this._keyToIndex.clear();
    for (let i = 0; i < this._items.length; i++) {
      this._keyToIndex.set(String(this.getKey(this._items[i], i)), i);
    }
    this._prefixSums = buildPrefixSums(
      this._items.length,
      (i) => this._resolveItemHeight(i),
      this.defaultItemHeight,
    );
  }

  _syncSpacers(topPx, bottomPx) {
    setStyleIfChanged(this._topSpacerEl, "height", `${Math.max(0, Math.round(topPx))}px`);
    setStyleIfChanged(this._bottomSpacerEl, "height", `${Math.max(0, Math.round(bottomPx))}px`);
  }

  _shouldFollowBottom(wasNearBottom) {
    return wasNearBottom && !(this.isScrollSuppressedFn && this.isScrollSuppressedFn());
  }

  _applyScrollBottomIfNeeded(shouldFollow) {
    if (!shouldFollow || !this.scrollContainer) return;
    const targetTop = Math.max(
      Number(this.scrollContainer.scrollHeight || 0),
      Math.round(this._window.totalHeight || 0),
    );
    this.scrollContainer.scrollTop = targetTop;
  }

  _renderWindow({ stickToBottom = false } = {}) {
    const count = this._items.length;
    const isVirtual = count > this.threshold;
    this._mode = isVirtual ? "virtual" : "direct";

    if (!this._prefixSums || this._prefixSums.length !== count + 1) {
      this._rebuildIndexAndPrefix();
    }

    let win;
    if (!isVirtual) {
      const totalHeight = this._prefixSums[count] || 0;
      win = {
        startIndex: 0,
        endIndex: count - 1,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        totalHeight,
      };
    } else {
      const viewportHeight = Number(this.scrollContainer?.clientHeight || 600);
      const scrollTop = stickToBottom
        ? Math.max(0, (this._prefixSums[count] || 0) - viewportHeight)
        : Number(this.scrollContainer?.scrollTop || 0);
      win = computeVirtualWindow({
        itemCount: count,
        prefixSums: this._prefixSums,
        scrollTop,
        viewportHeight,
        overscan: this.overscan,
        defaultItemHeight: this.defaultItemHeight,
      });
    }

    this._window = win;
    this._syncSpacers(win.topSpacerPx, win.bottomSpacerPx);

    const visibleItems =
      win.endIndex >= win.startIndex ? this._items.slice(win.startIndex, win.endIndex + 1) : [];

    const patchStats = patchKeyedList(this._itemsHostEl, visibleItems, {
      keyAttr: this.keyAttr,
      getKey: (item, localIdx) => this.getKey(item, win.startIndex + localIdx),
      createNode: (item, localIdx) => {
        const absIdx = win.startIndex + localIdx;
        const key = String(this.getKey(item, absIdx));
        const node = this.createNode(item, absIdx);
        this._observeNode(node, key);
        return node;
      },
      updateNode: (node, item, localIdx) => {
        const absIdx = win.startIndex + localIdx;
        if (!this.updateNode) return false;
        return this.updateNode(node, item, absIdx);
      },
      removeNode: (node, key) => {
        this._unobserveNode(node, key);
      },
    });

    this._applyScrollBottomIfNeeded(stickToBottom);

    return {
      mode: this._mode,
      totalCount: count,
      renderedCount: visibleItems.length,
      startIndex: win.startIndex,
      endIndex: win.endIndex,
      topSpacerPx: win.topSpacerPx,
      bottomSpacerPx: win.bottomSpacerPx,
      totalHeight: win.totalHeight,
      ...patchStats,
    };
  }

  /**
   * Replace/sync the full logical timeline items array and reconcile DOM minimally.
   */
  setItems(items) {
    if (this._destroyed) return null;
    const wasNearBottom = isNearBottom(this.scrollContainer, this.scrollThresholdPx);
    this._pinnedToBottom = wasNearBottom;
    this._items = Array.isArray(items) ? [...items] : [];
    this._rebuildIndexAndPrefix();
    return this._renderWindow({ stickToBottom: this._shouldFollowBottom(wasNearBottom) });
  }

  /**
   * Incremental single-item append.
   * In direct mode (`<= threshold`), appends ONLY 1 DOM node without touching existing siblings.
   */
  appendItem(item) {
    if (this._destroyed || item === undefined || item === null) return null;
    const wasNearBottom = isNearBottom(this.scrollContainer, this.scrollThresholdPx);
    this._pinnedToBottom = wasNearBottom;

    const key = String(this.getKey(item, this._items.length));
    const existingIdx = this._keyToIndex.get(key);
    if (existingIdx !== undefined) {
      return this.updateItem(key, item);
    }

    const nextIdx = this._items.length;
    this._items.push(item);
    this._keyToIndex.set(key, nextIdx);

    const prevCount = nextIdx;
    const nextCount = this._items.length;

    // Fast path: stay in direct mode -> append strictly 1 DOM node without touching any existing node!
    if (this._mode === "direct" && nextCount <= this.threshold) {
      const h = this._resolveItemHeight(nextIdx);
      const nextPrefix = new Float64Array(nextCount + 1);
      if (this._prefixSums && this._prefixSums.length === prevCount + 1) {
        nextPrefix.set(this._prefixSums);
      } else {
        this._rebuildIndexAndPrefix();
        nextPrefix.set(this._prefixSums.subarray(0, prevCount + 1));
      }
      nextPrefix[nextCount] = nextPrefix[prevCount] + h;
      this._prefixSums = nextPrefix;

      const node = this.createNode(item, nextIdx);
      if (typeof node.setAttribute === "function") {
        node.setAttribute(this.keyAttr, key);
      }
      this._itemsHostEl.appendChild(node);
      this._observeNode(node, key);

      this._window = {
        startIndex: 0,
        endIndex: nextCount - 1,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        totalHeight: nextPrefix[nextCount],
      };

      const stick = this._shouldFollowBottom(wasNearBottom);
      this._applyScrollBottomIfNeeded(stick);

      return {
        mode: "direct",
        totalCount: nextCount,
        renderedCount: nextCount,
        startIndex: 0,
        endIndex: nextCount - 1,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        totalHeight: nextPrefix[nextCount],
        created: 1,
        updated: 0,
        moved: 0,
        removed: 0,
      };
    }

    // Transition to or update within virtualized mode
    this._rebuildIndexAndPrefix();
    return this._renderWindow({ stickToBottom: this._shouldFollowBottom(wasNearBottom) });
  }

  /**
   * Update a single item by key (or item object). Patches ONLY that mounted DOM node.
   */
  updateItem(keyOrItem, updatedItemOrFn) {
    if (this._destroyed) return { updated: false, mounted: false };
    let key;
    let nextItem;
    if (updatedItemOrFn === undefined) {
      key = String(this.getKey(keyOrItem, -1));
      nextItem = keyOrItem;
    } else {
      key = String(keyOrItem);
      const idxLookup = this._keyToIndex.get(key);
      if (idxLookup === undefined) return { updated: false, mounted: false };
      nextItem =
        typeof updatedItemOrFn === "function"
          ? updatedItemOrFn(this._items[idxLookup], idxLookup)
          : updatedItemOrFn;
    }

    const idx = this._keyToIndex.get(key);
    if (idx === undefined) return { updated: false, mounted: false };

    const wasNearBottom = isNearBottom(this.scrollContainer, this.scrollThresholdPx);
    this._items[idx] = nextItem;

    const node = this._mountedNodes.get(key);
    let updated = false;
    if (node && this.updateNode) {
      const res = this.updateNode(node, nextItem, idx);
      updated = res !== false;
    }

    if (updated && this._shouldFollowBottom(wasNearBottom)) {
      this._applyScrollBottomIfNeeded(true);
    }

    return { updated, mounted: Boolean(node) };
  }

  /**
   * Remove a single item by key.
   */
  removeItem(key) {
    if (this._destroyed) return null;
    const strKey = String(key);
    const idx = this._keyToIndex.get(strKey);
    if (idx === undefined) return null;

    this._items.splice(idx, 1);
    this._measuredHeights.delete(strKey);
    this._pendingResizeUpdates.delete(strKey);
    this._rebuildIndexAndPrefix();
    return this._renderWindow({ stickToBottom: false });
  }

  /**
   * Write back a measured real DOM height for an item key (used by ResizeObserver or tests).
   */
  measureItem(key, height) {
    if (this._destroyed) return false;
    const h = Number(height);
    if (!Number.isFinite(h) || h <= 0) return false;
    const strKey = String(key);
    this._pendingResizeUpdates.delete(strKey);
    return this._applyMeasuredHeights([{ key: strKey, height: h }]);
  }

  _applyMeasuredHeights(updates) {
    let anyChanged = false;
    let scrollAdjust = 0;
    const currentScrollTop = Number(this.scrollContainer?.scrollTop || 0);

    for (let i = 0; i < updates.length; i++) {
      const { key, height } = updates[i];
      const idx = this._keyToIndex.get(key);
      if (idx === undefined) continue;
      const prevHeight = this._resolveItemHeight(idx);
      if (Math.abs(height - prevHeight) < 0.5) continue;
      const itemBottomBefore =
        this._prefixSums && idx + 1 < this._prefixSums.length ? this._prefixSums[idx + 1] : 0;
      this._measuredHeights.set(key, height);
      anyChanged = true;

      if (
        this._mode === "virtual" &&
        !this._pinnedToBottom &&
        (idx < this._window.startIndex || (currentScrollTop > 0 && itemBottomBefore <= currentScrollTop))
      ) {
        scrollAdjust += height - prevHeight;
      }
    }

    if (!anyChanged) return false;

    this._rebuildIndexAndPrefix();
    if (this._mode === "virtual") {
      if (scrollAdjust !== 0 && this.scrollContainer) {
        this.scrollContainer.scrollTop = Math.max(0, Number(this.scrollContainer.scrollTop || 0) + scrollAdjust);
      }
      this._renderWindow({ stickToBottom: this._shouldFollowBottom(this._pinnedToBottom) });
    } else {
      this._window.totalHeight = this._prefixSums[this._items.length] || 0;
      if (this._shouldFollowBottom(this._pinnedToBottom)) {
        this._applyScrollBottomIfNeeded(true);
      }
    }
    return true;
  }

  /**
   * Recompute visible window from current `scrollContainer.scrollTop`.
   */
  onScroll({ immediate = true } = {}) {
    if (this._destroyed) return null;
    this._pinnedToBottom = isNearBottom(this.scrollContainer, this.scrollThresholdPx);
    if (this._mode !== "virtual") return null;
    if (!immediate) {
      if (this._scrollRafId === null) {
        this._scrollRafId = this._raf(() => {
          this._scrollRafId = null;
          this._renderWindow({ stickToBottom: false });
        });
      }
      return null;
    }
    return this._renderWindow({ stickToBottom: false });
  }

  scrollToBottom() {
    if (this._destroyed) return;
    this._pinnedToBottom = true;
    if (this._mode === "virtual") {
      this._renderWindow({ stickToBottom: true });
    } else {
      this._applyScrollBottomIfNeeded(true);
    }
  }

  scrollToIndex(index, { align = "start" } = {}) {
    if (this._destroyed || !this.scrollContainer || this._items.length === 0) return;
    if (!this._prefixSums || this._prefixSums.length !== this._items.length + 1) {
      this._rebuildIndexAndPrefix();
    }
    const clamped = Math.max(0, Math.min(this._items.length - 1, Math.floor(Number(index) || 0)));
    const itemTop = this._prefixSums[clamped];
    const itemBottom = this._prefixSums[clamped + 1];
    const viewportHeight = Number(this.scrollContainer.clientHeight || 600);

    let targetTop = itemTop;
    if (align === "end") {
      targetTop = Math.max(0, itemBottom - viewportHeight);
    } else if (align === "center") {
      targetTop = Math.max(0, itemTop - (viewportHeight - (itemBottom - itemTop)) / 2);
    }

    this.scrollContainer.scrollTop = targetTop;
    this._pinnedToBottom = isNearBottom(this.scrollContainer, this.scrollThresholdPx);
    if (this._mode === "virtual") {
      this._renderWindow({ stickToBottom: false });
    }
  }

  getState() {
    return {
      mode: this._mode,
      itemCount: this._items.length,
      mountedCount: this._mountedNodes.size,
      startIndex: this._window.startIndex,
      endIndex: this._window.endIndex,
      topSpacerPx: this._window.topSpacerPx,
      bottomSpacerPx: this._window.bottomSpacerPx,
      totalHeight: this._window.totalHeight,
      pinnedToBottom: this._pinnedToBottom,
    };
  }

  getMountedNode(key) {
    return this._mountedNodes.get(String(key)) || null;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._scrollRafId !== null) {
      this._cancelRaf(this._scrollRafId);
      this._scrollRafId = null;
    }
    if (this._resizeFlushTimer !== null) {
      clearTimeout(this._resizeFlushTimer);
      this._resizeFlushTimer = null;
    }
    this._pendingResizeUpdates.clear();
    if (this.scrollContainer && typeof this.scrollContainer.removeEventListener === "function") {
      this.scrollContainer.removeEventListener("scroll", this._handleScroll);
    }
    if (this._resizeObserver && typeof this._resizeObserver.disconnect === "function") {
      this._resizeObserver.disconnect();
    }
    this._mountedNodes.clear();
    this._measuredHeights.clear();
    this._keyToIndex.clear();
    this._items = [];
  }
}

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  const exportsObj = {
    buildPrefixSums,
    findIndexAtOffset,
    computeVirtualWindow,
    TimelineVirtualizer,
  };
  Object.assign(ns, exportsObj);
  ns.timelineVirtualizer = exportsObj;
}
