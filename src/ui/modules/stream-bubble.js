/**
 * Zero-build native ESM 60fps streaming bubble controller.
 *
 * - Mutates ONLY dedicated `[data-stream-bubble="memberId"]` nodes at the bottom
 *   of the target container; never re-renders historical message DOM.
 * - Coalesces high-frequency text/activity deltas inside `requestAnimationFrame`
 *   (safe fallback in Node.js environments).
 * - Preserves sticky bottom auto-scroll only when the user is already near bottom;
 *   never pulls the user down while reading earlier messages.
 */

const RAW_TOOL_PREFIX_RE = /^(?:called\s+mcp_[\w-]+[:.\s]*|read\s+|edit\s+|write\s+|bash\s+|run\s+|grep\s+|glob\s+|search\s+)/i;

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

/**
 * Normalize live activity text into a single calm Chinese line without raw English tool prefixes.
 */
export function normalizeStreamingActivity(raw) {
  const s = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  if (/^read\s+/i.test(s)) return `正在读取 ${s.replace(/^read\s+/i, "").trim()}`;
  if (/^(?:edit|write)\s+/i.test(s)) return `正在编辑 ${s.replace(/^(?:edit|write)\s+/i, "").trim()}`;
  if (/^(?:bash|run)\s+/i.test(s)) return `正在执行 ${s.replace(/^(?:bash|run)\s+/i, "").trim()}`;
  if (/^(?:grep|glob|search)\s+/i.test(s)) return `正在检索 ${s.replace(/^(?:grep|glob|search)\s+/i, "").trim()}`;
  if (/^called\s+mcp_/i.test(s)) return `正在处理 ${s.replace(RAW_TOOL_PREFIX_RE, "").trim() || "工具调用"}`;
  return s;
}

/**
 * Determine whether a scrollable container is currently anchored near the bottom.
 */
export function isContainerNearBottom(scroller, thresholdPx = 80) {
  if (!scroller) return true;
  const scrollHeight = Number(scroller.scrollHeight || 0);
  const clientHeight = Number(scroller.clientHeight || 0);
  const scrollTop = Number(scroller.scrollTop || 0);
  if (scrollHeight <= clientHeight) return true;
  const distance = scrollHeight - (scrollTop + clientHeight);
  return distance <= Math.max(0, Number(thresholdPx) || 0);
}

function findDirectStreamBubble(host, memberId) {
  if (!host) return null;
  const target = String(memberId);
  if (typeof host.querySelector === "function") {
    try {
      const escaped = typeof globalThis.CSS !== "undefined" && typeof globalThis.CSS.escape === "function"
        ? globalThis.CSS.escape(target)
        : target.replace(/["\\]/g, "\\$&");
      const found = host.querySelector(`[data-stream-bubble="${escaped}"]`);
      if (found) return found;
    } catch {
      // Fall through to linear child scan for minimal mock DOMs
    }
  }
  const children = host.children || host.childNodes || [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (!child) continue;
    const attrVal =
      typeof child.getAttribute === "function"
        ? child.getAttribute("data-stream-bubble")
        : child.dataset?.streamBubble;
    if (attrVal === target) return child;
  }
  return null;
}

function setNodeHidden(node, hidden) {
  if (!node) return;
  if (node.classList && typeof node.classList.toggle === "function") {
    node.classList.toggle("hidden", Boolean(hidden));
  } else if (typeof node.className === "string") {
    const parts = new Set(node.className.split(/\s+/).filter(Boolean));
    if (hidden) parts.add("hidden");
    else parts.delete("hidden");
    node.className = Array.from(parts).join(" ");
  }
}

export class StreamBubbleController {
  /**
   * @param {HTMLElement} container Target chat container (or timeline host)
   * @param {object} [options]
   */
  constructor(container, options = {}) {
    if (!container) {
      throw new Error("StreamBubbleController requires a container element");
    }
    this.container = container;
    this.slotContainer = options.slotContainer || container;
    this.scrollContainer = options.scrollContainer || container;
    this.renderMarkdownFn = typeof options.renderMarkdownFn === "function" ? options.renderMarkdownFn : null;
    this.scrollThresholdPx =
      Number.isFinite(Number(options.scrollThresholdPx)) ? Math.max(0, Number(options.scrollThresholdPx)) : 80;
    this.isScrollSuppressedFn =
      typeof options.isScrollSuppressedFn === "function" ? options.isScrollSuppressedFn : null;
    this._raf = typeof options.raf === "function" ? options.raf : defaultRaf;
    this._cancelRaf = typeof options.cancelRaf === "function" ? options.cancelRaf : defaultCancelRaf;
    this._now = typeof options.now === "function" ? options.now : () => Date.now();
    this._doc = options.documentRef || container.ownerDocument || (typeof document !== "undefined" ? document : null);

    /** @type {Map<string, object>} */
    this._streams = new Map();
    /** @type {Set<string>} */
    this._dirty = new Set();
    this._rafId = null;
    this._destroyed = false;
    this._flushCount = 0;
  }

  get flushCount() {
    return this._flushCount;
  }

  isNearBottom() {
    return isContainerNearBottom(this.scrollContainer, this.scrollThresholdPx);
  }

  getActiveMemberIds() {
    const ids = [];
    for (const [id, rec] of this._streams.entries()) {
      if (rec.active) ids.push(id);
    }
    return ids;
  }

  getBubbleElement(memberId) {
    const rec = this._streams.get(String(memberId || ""));
    if (rec && rec.el) return rec.el;
    return findDirectStreamBubble(this.slotContainer, memberId);
  }

  _ensureRecord(memberId, meta = {}) {
    const id = String(memberId || "");
    let rec = this._streams.get(id);
    if (!rec) {
      rec = {
        memberId: id,
        label: String(meta.label || id),
        role: String(meta.role || "dev"),
        text: "",
        thinking: "",
        activity: "",
        active: true,
        startedAt: Number(meta.startedAt || 0) || this._now(),
        el: null,
        senderEl: null,
        statusEl: null,
        activityEl: null,
        contentEl: null,
        textNode: null,
        cursorEl: null,
        lastRenderedText: null,
        lastRenderedActivity: null,
        lastRenderedLabel: null,
        lastRenderedActive: null,
      };
      this._streams.set(id, rec);
    } else {
      if (meta.label !== undefined && String(meta.label)) rec.label = String(meta.label);
      if (meta.role !== undefined && String(meta.role)) rec.role = String(meta.role);
      if (meta.startedAt && !rec.startedAt) rec.startedAt = Number(meta.startedAt);
    }
    return rec;
  }

  /**
   * Enqueue an incremental text delta for `memberId`, flushed on the next rAF tick.
   */
  appendDelta(memberId, textDelta, meta = {}) {
    if (this._destroyed || !memberId) return;
    const rec = this._ensureRecord(memberId, meta);
    if (typeof textDelta === "string" && textDelta.length > 0) {
      rec.text += textDelta;
    }
    if (typeof meta.thinkingDelta === "string" && meta.thinkingDelta.length > 0) {
      rec.thinking += meta.thinkingDelta;
    }
    if (typeof meta.activity === "string") {
      rec.activity = meta.activity;
    }
    if (meta.active !== undefined) {
      rec.active = Boolean(meta.active);
    } else {
      rec.active = true;
    }
    this._dirty.add(rec.memberId);
    this._scheduleFlush();
  }

  /**
   * Synchronize full or partial stream state (e.g. from `StreamStateStore.get()`).
   */
  updateStream(memberId, streamState = {}) {
    if (this._destroyed || !memberId || !streamState) return;
    const rec = this._ensureRecord(memberId, streamState);
    if (typeof streamState.text === "string") {
      rec.text = streamState.text;
    } else if (typeof streamState.textDelta === "string") {
      rec.text += streamState.textDelta;
    }
    if (typeof streamState.thinking === "string") {
      rec.thinking = streamState.thinking;
    } else if (typeof streamState.thinkingDelta === "string") {
      rec.thinking += streamState.thinkingDelta;
    }
    if (typeof streamState.activity === "string") {
      rec.activity = streamState.activity;
    }
    if (streamState.active !== undefined) {
      rec.active = Boolean(streamState.active);
    }
    this._dirty.add(rec.memberId);
    this._scheduleFlush();
  }

  _scheduleFlush() {
    if (this._destroyed || this._rafId !== null) return;
    this._rafId = this._raf(() => {
      this._rafId = null;
      this.flush();
    });
  }

  _ensureBubbleDom(rec) {
    if (rec.el && rec.el.parentNode === this.slotContainer) {
      return rec.el;
    }
    const existing = findDirectStreamBubble(this.slotContainer, rec.memberId);
    if (existing) {
      rec.el = existing;
      rec.senderEl = existing.querySelector?.(".sb-sender") || null;
      rec.statusEl = existing.querySelector?.(".sb-status") || null;
      rec.activityEl = existing.querySelector?.(".sb-activity") || null;
      rec.contentEl = existing.querySelector?.(".sb-content") || null;
      rec.cursorEl = existing.querySelector?.(".sb-cursor") || null;
      return existing;
    }

    const doc = this._doc;
    if (!doc || typeof doc.createElement !== "function") {
      throw new Error("StreamBubbleController requires a DOM document (or options.documentRef)");
    }

    const row = doc.createElement("article");
    row.className = "sb-row";
    row.setAttribute("data-stream-bubble", rec.memberId);
    row.setAttribute("data-role", rec.role);
    row.setAttribute("data-streaming", rec.active ? "true" : "false");

    const col = doc.createElement("div");
    col.className = "sb-col";

    const head = doc.createElement("div");
    head.className = "sb-head";

    const sender = doc.createElement("span");
    sender.className = "sb-sender";
    sender.textContent = rec.label;

    const status = doc.createElement("span");
    status.className = "sb-status";
    status.textContent = rec.active ? "输出中" : "";

    head.appendChild(sender);
    head.appendChild(status);

    const bubble = doc.createElement("div");
    bubble.className = "sb-bubble";

    const activity = doc.createElement("div");
    activity.className = "sb-activity hidden";

    const body = doc.createElement("div");
    body.className = "sb-body";

    const content = doc.createElement("div");
    content.className = "sb-content prose";

    const cursor = doc.createElement("span");
    cursor.className = "sb-cursor";
    cursor.setAttribute("aria-hidden", "true");

    body.appendChild(content);
    body.appendChild(cursor);
    bubble.appendChild(activity);
    bubble.appendChild(body);
    col.appendChild(head);
    col.appendChild(bubble);
    row.appendChild(col);

    // Append exclusively at the bottom of the slot container without touching prior siblings.
    this.slotContainer.appendChild(row);

    rec.el = row;
    rec.senderEl = sender;
    rec.statusEl = status;
    rec.activityEl = activity;
    rec.contentEl = content;
    rec.textNode = null;
    rec.cursorEl = cursor;
    return row;
  }

  _renderRecord(rec) {
    const el = this._ensureBubbleDom(rec);

    if (rec.lastRenderedLabel !== rec.label && rec.senderEl) {
      rec.senderEl.textContent = rec.label;
      rec.lastRenderedLabel = rec.label;
    }

    if (rec.lastRenderedActive !== rec.active) {
      el.setAttribute("data-streaming", rec.active ? "true" : "false");
      if (rec.statusEl) {
        rec.statusEl.textContent = rec.active ? "输出中" : "";
        setNodeHidden(rec.statusEl, !rec.active);
      }
      if (rec.cursorEl) {
        setNodeHidden(rec.cursorEl, !rec.active);
      }
      rec.lastRenderedActive = rec.active;
    }

    const displayActivity = normalizeStreamingActivity(rec.activity);
    if (rec.lastRenderedActivity !== displayActivity && rec.activityEl) {
      rec.activityEl.textContent = displayActivity;
      setNodeHidden(rec.activityEl, !displayActivity);
      rec.lastRenderedActivity = displayActivity;
    }

    if (rec.lastRenderedText !== rec.text && rec.contentEl) {
      if (this.renderMarkdownFn) {
        rec.contentEl.innerHTML = String(
          this.renderMarkdownFn(rec.text, { isStreaming: rec.active, memberId: rec.memberId }) ?? "",
        );
        rec.textNode = null;
      } else if (this._doc && typeof this._doc.createTextNode === "function") {
        if (!rec.textNode || rec.textNode.parentNode !== rec.contentEl) {
          rec.contentEl.textContent = "";
          rec.textNode = this._doc.createTextNode(rec.text);
          rec.contentEl.appendChild(rec.textNode);
        } else {
          rec.textNode.nodeValue = rec.text;
        }
      } else {
        rec.contentEl.textContent = rec.text;
      }
      rec.lastRenderedText = rec.text;
    }
  }

  /**
   * Synchronously flush all queued stream updates into their dedicated bottom bubbles.
   * Respects sticky bottom scroll behavior.
   */
  flush() {
    if (this._destroyed) return 0;
    if (this._rafId !== null) {
      this._cancelRaf(this._rafId);
      this._rafId = null;
    }
    if (this._dirty.size === 0) return 0;

    const shouldStickBottom =
      this.isNearBottom() && !(this.isScrollSuppressedFn && this.isScrollSuppressedFn());

    let updated = 0;
    for (const memberId of this._dirty) {
      const rec = this._streams.get(memberId);
      if (!rec) continue;
      this._renderRecord(rec);
      updated++;
    }
    this._dirty.clear();
    this._flushCount++;

    if (shouldStickBottom && this.scrollContainer) {
      this.scrollContainer.scrollTop = this.scrollContainer.scrollHeight;
    }
    return updated;
  }

  /**
   * Finalize streaming for `memberId`, optionally seamlessly handing off to a
   * persisted canonical message DOM node without layout jump.
   */
  finalize(memberId, { finalText, replaceWithNode = null, remove = false } = {}) {
    if (this._destroyed || !memberId) return null;
    const id = String(memberId);
    const rec = this._streams.get(id);
    if (!rec) {
      if (replaceWithNode && this.slotContainer) {
        this.slotContainer.appendChild(replaceWithNode);
      }
      return replaceWithNode || null;
    }

    const shouldStickBottom =
      this.isNearBottom() && !(this.isScrollSuppressedFn && this.isScrollSuppressedFn());
    const prevScrollTop = Number(this.scrollContainer?.scrollTop || 0);

    rec.active = false;
    if (typeof finalText === "string") {
      rec.text = finalText;
    }
    this._dirty.delete(id);

    if (replaceWithNode) {
      const bubbleEl = rec.el || findDirectStreamBubble(this.slotContainer, id);
      if (bubbleEl && bubbleEl.parentNode) {
        bubbleEl.parentNode.insertBefore(replaceWithNode, bubbleEl);
        bubbleEl.parentNode.removeChild(bubbleEl);
      } else {
        this.slotContainer.appendChild(replaceWithNode);
      }
      this._streams.delete(id);
      if (this.scrollContainer) {
        this.scrollContainer.scrollTop = shouldStickBottom
          ? this.scrollContainer.scrollHeight
          : prevScrollTop;
      }
      return replaceWithNode;
    }

    if (remove) {
      this.remove(id);
      return null;
    }

    this._renderRecord(rec);
    if (shouldStickBottom && this.scrollContainer) {
      this.scrollContainer.scrollTop = this.scrollContainer.scrollHeight;
    }
    return rec.el;
  }

  /**
   * Alias for seamless handoff from streaming bubble to a final persisted message node.
   */
  commitToMessage(memberId, finalNode) {
    return this.finalize(memberId, { replaceWithNode: finalNode });
  }

  /**
   * Remove a streaming bubble node for `memberId` without touching historical nodes.
   */
  remove(memberId) {
    const id = String(memberId || "");
    this._dirty.delete(id);
    const rec = this._streams.get(id);
    const el = rec?.el || findDirectStreamBubble(this.slotContainer, id);
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
    this._streams.delete(id);
  }

  clearAll() {
    for (const id of Array.from(this._streams.keys())) {
      this.remove(id);
    }
    this._dirty.clear();
  }

  destroy() {
    if (this._rafId !== null) {
      this._cancelRaf(this._rafId);
      this._rafId = null;
    }
    this.clearAll();
    this._destroyed = true;
  }
}

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  const exportsObj = {
    StreamBubbleController,
    isContainerNearBottom,
    normalizeStreamingActivity,
  };
  Object.assign(ns, exportsObj);
  ns.streamBubble = exportsObj;
}
