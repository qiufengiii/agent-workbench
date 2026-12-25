/**
 * Zero-build native ESM calm streaming presentation controller (Plan A).
 *
 * - Single-focus silent streaming: at most ONE primary focus stream renders as a
 *   frameless editorial document flow aligned with persisted messages (no heavy
 *   card wrapper, zero blinking cursor, zero pulse/spinner animations).
 * - Parallel convergence: concurrent background sub-roles (dev / qa / custom /
 *   mr_review) NEVER stack multiple stream bubbles; they collapse into a single
 *   compact static summary bar (`.sb-parallel-bar`) with click-to-toggle
 *   single-select bounded preview (`.sb-parallel-preview`, max-height 200px).
 * - Real-time protocol tail hiding: strips trailing fenced `group-actions` /
 *   `master-actions` blocks (including partial opening fences) from visible
 *   render while keeping the complete raw text intact in memory.
 * - Gentle reading cadence: throttles visual updates to `flushIntervalMs = 130`
 *   coalesced with `requestAnimationFrame`, while `flushNow()`, `clearMember()`,
 *   and `finalize()` commit synchronously without waiting.
 * - Preserves sticky bottom auto-scroll only when the user is already near bottom;
 *   never pulls the user down while reading earlier messages.
 */

export const DEFAULT_FLUSH_INTERVAL_MS = 130;

const RAW_TOOL_PREFIX_RE = /^(?:called\s+mcp_[\w-]+[:.\s]*|read\s+|edit\s+|write\s+|bash\s+|run\s+|grep\s+|glob\s+|search\s+)/i;
const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*([^\r\n]*)$/;
const PROTOCOL_FENCE_TAGS = ["group-actions", "master-actions"];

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

function defaultSetTimer(cb, ms) {
  return setTimeout(cb, ms);
}

function defaultClearTimer(id) {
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

function isExactProtocolTag(token) {
  return token === "group-actions" || token === "master-actions";
}

function isPartialProtocolTag(token) {
  if (!token || token.length < 2) return false;
  for (let i = 0; i < PROTOCOL_FENCE_TAGS.length; i++) {
    if (PROTOCOL_FENCE_TAGS[i].startsWith(token)) return true;
  }
  return false;
}

/**
 * Strip trailing fenced `group-actions` / `master-actions` blocks (complete,
 * unclosed, or partial opening fence lines such as ```group / ```group-actions)
 * from streaming display text without modifying the raw buffer in memory.
 */
export function stripStreamingProtocolTail(text) {
  if (typeof text !== "string" || text.length === 0) return "";

  const lines = [];
  let pos = 0;
  while (pos <= text.length) {
    const nlIdx = text.indexOf("\n", pos);
    if (nlIdx < 0) {
      lines.push({
        start: pos,
        end: text.length,
        raw: text.slice(pos).replace(/\r$/, ""),
      });
      break;
    }
    lines.push({
      start: pos,
      end: nlIdx + 1,
      raw: text.slice(pos, nlIdx).replace(/\r$/, ""),
    });
    pos = nlIdx + 1;
    if (pos === text.length) break;
  }

  let lastNonEmptyIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].raw.trim().length > 0) {
      lastNonEmptyIdx = i;
      break;
    }
  }
  if (lastNonEmptyIdx < 0) return text;

  let openFence = null;
  const completedProtocolBlocks = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = FENCE_LINE_RE.exec(line.raw);
    if (!match) continue;

    const fenceStr = match[1];
    const fenceChar = fenceStr[0];
    const fenceLen = fenceStr.length;
    const info = String(match[2] || "").trim().toLowerCase();

    if (openFence) {
      if (fenceChar === openFence.char && fenceLen >= openFence.len && info === "") {
        if (openFence.isProtocol) {
          completedProtocolBlocks.push({
            startOffset: openFence.startOffset,
            endOffset: line.end,
          });
        }
        openFence = null;
      }
      continue;
    }

    const firstToken = info.split(/\s+/)[0] || "";
    const isSingleInfoToken = info.length > 0 && !/\s/.test(info);
    const isExact = isExactProtocolTag(firstToken);
    const isTrailingPartial = i === lastNonEmptyIdx && isSingleInfoToken && isPartialProtocolTag(firstToken);

    openFence = {
      char: fenceChar,
      len: fenceLen,
      isProtocol: isExact || isTrailingPartial,
      startOffset: line.start,
    };
  }

  let cutOffset = -1;
  if (openFence && openFence.isProtocol) {
    cutOffset = openFence.startOffset;
  } else if (!openFence && completedProtocolBlocks.length > 0) {
    let tailEnd = text.length;
    for (let i = completedProtocolBlocks.length - 1; i >= 0; i--) {
      const blk = completedProtocolBlocks[i];
      const between = text.slice(blk.endOffset, tailEnd);
      if (/^[ \t\r\n]*$/.test(between)) {
        cutOffset = blk.startOffset;
        tailEnd = blk.startOffset;
      } else {
        break;
      }
    }
  }

  if (cutOffset < 0) return text;
  return text.slice(0, cutOffset).replace(/[ \t\r\n]+$/, "");
}

function normalizePrimaryIdSet(primaryMemberIds) {
  if (primaryMemberIds === undefined || primaryMemberIds === null) {
    return { hasHint: false, ids: new Set() };
  }
  const ids = new Set();
  if (primaryMemberIds instanceof Set || Array.isArray(primaryMemberIds)) {
    for (const raw of primaryMemberIds) {
      const s = String(raw || "").trim();
      if (s) ids.add(s);
    }
    return { hasHint: true, ids };
  }
  if (typeof primaryMemberIds[Symbol.iterator] === "function" && typeof primaryMemberIds !== "string") {
    for (const raw of primaryMemberIds) {
      const s = String(raw || "").trim();
      if (s) ids.add(s);
    }
    return { hasHint: true, ids };
  }
  const single = String(primaryMemberIds || "").trim();
  if (single) ids.add(single);
  return { hasHint: true, ids };
}

function extractStreamMemberId(item) {
  if (!item || typeof item !== "object") return "";
  return String(item.memberId || item.id || "").trim();
}

/**
 * Classify concurrent streams into strictly AT MOST ONE `primary` focus stream
 * and zero or more `parallel` background streams.
 *
 * Priority for `primary`:
 * 1. `role === 'moderator'` (always wins if streaming; at most 1).
 * 2. When `primaryMemberIds` is provided: first active stream in `primaryMemberIds`
 *    (covers sole non-system member in 1-on-1 chats and sole explicit `@` target
 *    from the owner's latest message when no moderator is simultaneously streaming).
 * 3. When `primaryMemberIds` is omitted (standalone usage): if exactly 1 stream is
 *    present, treat it as primary; if 2+ non-moderator streams are concurrent,
 *    collapse all of them into `parallel`.
 *
 * @param {Array<object>|Map<string, object>|Iterable<object>} streams
 * @param {{ primaryMemberIds?: Set<string>|Array<string>|null, includeInactive?: boolean }} [options]
 * @returns {{ primary: object|null, parallel: Array<object>, primaryMemberId: string|null }}
 */
export function classifyStreamFocus(streams, options = {}) {
  const list = [];
  if (streams instanceof Map) {
    for (const val of streams.values()) {
      if (val && typeof val === "object" && extractStreamMemberId(val)) list.push(val);
    }
  } else if (Array.isArray(streams)) {
    for (let i = 0; i < streams.length; i++) {
      const val = streams[i];
      if (val && typeof val === "object" && extractStreamMemberId(val)) list.push(val);
    }
  } else if (streams && typeof streams[Symbol.iterator] === "function") {
    for (const val of streams) {
      if (val && typeof val === "object" && extractStreamMemberId(val)) list.push(val);
    }
  }

  const includeInactive = Boolean(options?.includeInactive);
  const candidates = includeInactive ? list : list.filter((item) => item.active !== false);
  if (candidates.length === 0) {
    return { primary: null, parallel: [], primaryMemberId: null };
  }

  const { hasHint, ids: primaryIds } = normalizePrimaryIdSet(options?.primaryMemberIds);
  const activeCandidates = candidates.filter((item) => item.active !== false);
  const pickPool = activeCandidates.length > 0 ? activeCandidates : candidates;

  let primary = null;

  // 1. Moderator always takes primary focus (prefer one explicitly in primaryIds if multiple)
  const moderators = pickPool.filter((item) => String(item.role || "").toLowerCase() === "moderator");
  if (moderators.length > 0) {
    primary =
      (hasHint && moderators.find((item) => primaryIds.has(extractStreamMemberId(item)))) ||
      moderators[0];
  }

  // 2. Explicit primaryMemberIds (sole chat member or sole @-targeted role when no moderator is outputting)
  if (!primary && hasHint) {
    primary = pickPool.find((item) => primaryIds.has(extractStreamMemberId(item))) || null;
  }

  // 3. Standalone fallback when no primaryMemberIds context is supplied
  if (!primary && !hasHint && pickPool.length === 1) {
    primary = pickPool[0];
  }

  const parallel = primary ? candidates.filter((item) => item !== primary) : candidates.slice();
  return {
    primary,
    parallel,
    primaryMemberId: primary ? extractStreamMemberId(primary) : null,
  };
}

/**
 * Produce a concise static Chinese status label for a collapsed parallel role chip.
 */
export function formatParallelMemberStatus(record) {
  const act = normalizeStreamingActivity(record?.activity || "");
  if (act) {
    if (/编辑|修改|写入|补丁/.test(act)) return "编辑中";
    if (/读取|查看|阅读/.test(act)) return "读取中";
    if (/检索|搜索|查找|扫描/.test(act)) return "检索中";
    if (/测试|单测|验证|校验|回归|\b(?:test|vitest|jest|pytest)\b/i.test(act)) return "验证中";
    if (/执行|运行|编译|构建|命令/.test(act)) return "执行中";
    if (/思考|分析|规划|梳理/.test(act)) return "思考中";
    if (act.length <= 6 && !/\s/.test(act)) return act;
    return "处理中";
  }
  const visibleText = stripStreamingProtocolTail(String(record?.text || "")).trim();
  if (visibleText.length > 0) return "输出中";
  if (record?.active === false) return "已完成";
  return "就绪";
}

function findDirectStreamBubble(host, memberId) {
  if (!host) return null;
  const target = String(memberId || "");
  if (!target) return null;
  if (typeof host.querySelector === "function") {
    try {
      const escaped =
        typeof globalThis.CSS !== "undefined" && typeof globalThis.CSS.escape === "function"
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
    this.renderMarkdownFn = typeof options.renderMarkdownFn === "function" ? options.renderMarkdownFn : null; this.chatId = options.chatId ? String(options.chatId) : "";
    this.scrollThresholdPx =
      Number.isFinite(Number(options.scrollThresholdPx)) ? Math.max(0, Number(options.scrollThresholdPx)) : 80;
    this.flushIntervalMs =
      options.flushIntervalMs !== undefined && Number.isFinite(Number(options.flushIntervalMs))
        ? Math.max(0, Number(options.flushIntervalMs))
        : DEFAULT_FLUSH_INTERVAL_MS;
    this.isScrollSuppressedFn =
      typeof options.isScrollSuppressedFn === "function" ? options.isScrollSuppressedFn : null;
    this._primaryMemberIds = options.primaryMemberIds !== undefined ? options.primaryMemberIds : null;
    this._resolvePrimaryMemberIds =
      typeof options.resolvePrimaryMemberIds === "function" ? options.resolvePrimaryMemberIds : null;
    this._raf = typeof options.raf === "function" ? options.raf : defaultRaf;
    this._cancelRaf = typeof options.cancelRaf === "function" ? options.cancelRaf : defaultCancelRaf;
    this._setTimer = typeof options.setTimer === "function" ? options.setTimer : defaultSetTimer;
    this._clearTimer = typeof options.clearTimer === "function" ? options.clearTimer : defaultClearTimer;
    this._now = typeof options.now === "function" ? options.now : () => Date.now();
    this._doc = options.documentRef || container.ownerDocument || (typeof document !== "undefined" ? document : null);

    /** @type {Map<string, object>} */
    this._streams = new Map();
    /** @type {Set<string>} */
    this._dirty = new Set();
    this._rafId = null;
    this._throttleTimer = null;
    this._lastFlushAt = 0;
    this._destroyed = false;
    this._flushCount = 0;

    /** @type {object|null} */
    this._primaryView = null;
    /** @type {object|null} */
    this._parallelView = null;
    /** @type {string|null} */
    this._selectedParallelMemberId = null;
  }

  get flushCount() {
    return this._flushCount;
  }

  isNearBottom() {
    return isContainerNearBottom(this.scrollContainer, this.scrollThresholdPx);
  }

  setPrimaryMemberIds(ids) {
    this._primaryMemberIds = ids !== undefined ? ids : null;
    if (!this._destroyed && this._streams.size > 0) {
      this._renderAll();
    }
  }

  _getEffectivePrimaryMemberIds() {
    if (this._resolvePrimaryMemberIds) {
      const resolved = this._resolvePrimaryMemberIds();
      if (resolved !== undefined && resolved !== null) return resolved;
    }
    return this._primaryMemberIds;
  }

  getActiveMemberIds() {
    const ids = [];
    for (const [id, rec] of this._streams.entries()) {
      if (rec.active) ids.push(id);
    }
    return ids;
  }

  getManagedMemberIds() {
    return Array.from(this._streams.keys());
  }

  hasMember(memberId) {
    return this._streams.has(String(memberId || ""));
  }

  getRawText(memberId) {
    return this._streams.get(String(memberId || ""))?.text ?? "";
  }

  getPrimaryMemberId() {
    return this._primaryView?.memberId || null;
  }

  getSelectedParallelMemberId() {
    return this._selectedParallelMemberId;
  }

  getBubbleElement(memberId) {
    const target = String(memberId || "");
    if (!target) return null;
    if (this._primaryView && this._primaryView.memberId === target && this._primaryView.row) {
      return this._primaryView.row;
    }
    return findDirectStreamBubble(this.slotContainer, target);
  }

  getParallelBarElement() {
    return this._parallelView?.barEl || null;
  }

  getParallelPreviewElement() {
    return this._parallelView?.previewEl || null;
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
   * Enqueue an incremental text delta for `memberId`, coalesced at reading cadence.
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
    const id = String(memberId);
    const existed = this._streams.has(id);
    const prev = existed ? this._streams.get(id) : null;
    const prevLabel = prev?.label;
    const prevRole = prev?.role;
    const prevText = prev?.text;
    const prevThinking = prev?.thinking;
    const prevActivity = prev?.activity;
    const prevActive = prev?.active;

    const rec = this._ensureRecord(id, streamState);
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

    const changed =
      !existed ||
      rec.label !== prevLabel ||
      rec.role !== prevRole ||
      rec.text !== prevText ||
      rec.thinking !== prevThinking ||
      rec.activity !== prevActivity ||
      rec.active !== prevActive;
    if (!changed) return;

    this._dirty.add(rec.memberId);
    this._scheduleFlush();
  }

  _cancelPendingSchedule() {
    if (this._throttleTimer !== null) {
      this._clearTimer(this._throttleTimer);
      this._throttleTimer = null;
    }
    if (this._rafId !== null) {
      this._cancelRaf(this._rafId);
      this._rafId = null;
    }
  }

  _scheduleRafFlush() {
    if (this._destroyed || this._rafId !== null) return;
    let invokedSync = false;
    const id = this._raf(() => {
      invokedSync = true;
      this._rafId = null;
      this.flush();
    });
    if (!invokedSync) {
      this._rafId = id;
    }
  }

  _scheduleFlush() {
    if (this._destroyed) return;
    if (this._rafId !== null || this._throttleTimer !== null) return;
    const interval = this.flushIntervalMs;
    if (interval > 0 && this._lastFlushAt > 0) {
      const elapsed = Math.max(0, this._now() - this._lastFlushAt);
      const remaining = interval - elapsed;
      if (remaining > 0) {
        let invokedSync = false;
        const tid = this._setTimer(() => {
          invokedSync = true;
          this._throttleTimer = null;
          if (this._destroyed || this._dirty.size === 0) return;
          this._scheduleRafFlush();
        }, remaining);
        if (!invokedSync) {
          this._throttleTimer = tid;
        }
        return;
      }
    }
    this._scheduleRafFlush();
  }

  _requireDoc() {
    const doc = this._doc;
    if (!doc || typeof doc.createElement !== "function") {
      throw new Error("StreamBubbleController requires a DOM document (or options.documentRef)");
    }
    return doc;
  }

  _renderTextIntoContainer(targetEl, textNodeRef, displayText, { isStreaming, memberId }) {
    if (!targetEl) return null;
    if (this.renderMarkdownFn) {
      targetEl.innerHTML = String(this.renderMarkdownFn(displayText, { isStreaming, memberId, ...(this.chatId ? { chatId: this.chatId } : {}) }) ?? "");
      return null;
    }
    if (this._doc && typeof this._doc.createTextNode === "function") {
      if (!textNodeRef || textNodeRef.parentNode !== targetEl) {
        targetEl.textContent = "";
        const nextNode = this._doc.createTextNode(displayText);
        targetEl.appendChild(nextNode);
        return nextNode;
      }
      textNodeRef.nodeValue = displayText;
      return textNodeRef;
    }
    targetEl.textContent = displayText;
    return null;
  }

  _ensurePrimaryDom(rec) {
    if (this._primaryView && this._primaryView.row?.parentNode === this.slotContainer) {
      return this._primaryView;
    }
    const doc = this._requireDoc();

    const row = doc.createElement("article");
    row.className = "sb-row sb-primary-row";
    row.setAttribute("data-stream-bubble", rec.memberId);
    row.setAttribute("data-stream-focus", "primary");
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
    status.textContent = rec.active ? "生成中" : "";

    head.appendChild(sender);
    head.appendChild(status);

    const activity = doc.createElement("div");
    activity.className = "sb-activity hidden";

    const bubble = doc.createElement("div");
    bubble.className = "sb-bubble sb-primary-body";

    const body = doc.createElement("div");
    body.className = "sb-body";

    const content = doc.createElement("div");
    content.className = "sb-content prose";

    // Strictly zero cursor element: no `.sb-cursor` node is ever created.
    body.appendChild(content);
    bubble.appendChild(activity);
    bubble.appendChild(body);
    col.appendChild(head);
    col.appendChild(bubble);
    row.appendChild(col);

    // Mount primary flow immediately above parallel bar (if present) without touching historical siblings.
    if (this._parallelView?.wrap && this._parallelView.wrap.parentNode === this.slotContainer) {
      this.slotContainer.insertBefore(row, this._parallelView.wrap);
    } else {
      this.slotContainer.appendChild(row);
    }

    this._primaryView = {
      row,
      senderEl: sender,
      statusEl: status,
      activityEl: activity,
      bodyEl: body,
      contentEl: content,
      textNode: null,
      memberId: rec.memberId,
      renderedLabel: null,
      renderedRole: null,
      renderedActive: null,
      renderedActivity: null,
      renderedText: null,
    };
    return this._primaryView;
  }

  _removePrimaryDom() {
    if (this._primaryView?.row && this._primaryView.row.parentNode) {
      this._primaryView.row.parentNode.removeChild(this._primaryView.row);
    }
    this._primaryView = null;
  }

  _renderPrimary(rec) {
    if (!rec) {
      this._removePrimaryDom();
      return;
    }

    const view = this._ensurePrimaryDom(rec);
    const memberChanged = view.memberId !== rec.memberId;
    if (memberChanged) {
      view.memberId = rec.memberId;
      view.row.setAttribute("data-stream-bubble", rec.memberId);
      view.renderedLabel = null;
      view.renderedRole = null;
      view.renderedActive = null;
      view.renderedActivity = null;
      view.renderedText = null;
      view.textNode = null;
    }

    if (view.renderedRole !== rec.role) {
      view.row.setAttribute("data-role", rec.role);
      view.renderedRole = rec.role;
    }

    if (view.renderedLabel !== rec.label && view.senderEl) {
      view.senderEl.textContent = rec.label;
      view.renderedLabel = rec.label;
    }

    if (view.renderedActive !== rec.active) {
      view.row.setAttribute("data-streaming", rec.active ? "true" : "false");
      if (view.statusEl) {
        view.statusEl.textContent = rec.active ? "生成中" : "";
        setNodeHidden(view.statusEl, !rec.active);
      }
      view.renderedActive = rec.active;
    }

    const displayActivity = normalizeStreamingActivity(rec.activity);
    if (view.renderedActivity !== displayActivity && view.activityEl) {
      view.activityEl.textContent = displayActivity;
      if (displayActivity) {
        view.activityEl.setAttribute("title", displayActivity);
      } else if (typeof view.activityEl.removeAttribute === "function") {
        view.activityEl.removeAttribute("title");
      }
      setNodeHidden(view.activityEl, !displayActivity);
      view.renderedActivity = displayActivity;
    }

    const displayText = stripStreamingProtocolTail(rec.text);
    if (view.renderedText !== displayText && view.contentEl) {
      if (displayText.length === 0) {
        view.contentEl.textContent = "";
        view.textNode = null;
        setNodeHidden(view.bodyEl, true);
      } else {
        view.textNode = this._renderTextIntoContainer(view.contentEl, view.textNode, displayText, {
          isStreaming: rec.active,
          memberId: rec.memberId,
        });
        setNodeHidden(view.bodyEl, false);
      }
      view.renderedText = displayText;
    }
  }

  _ensureParallelDom() {
    if (this._parallelView && this._parallelView.wrap?.parentNode === this.slotContainer) {
      return this._parallelView;
    }
    const doc = this._requireDoc();

    const wrap = doc.createElement("section");
    wrap.className = "sb-parallel-wrap";
    wrap.setAttribute("data-stream-parallel-wrap", "");

    const bar = doc.createElement("div");
    bar.className = "sb-parallel-bar";
    bar.setAttribute("data-stream-parallel-bar", "");
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "后台并行执行状态");

    const prefix = doc.createElement("span");
    prefix.className = "sb-parallel-prefix";

    const list = doc.createElement("div");
    list.className = "sb-parallel-list";

    bar.appendChild(prefix);
    bar.appendChild(list);

    const preview = doc.createElement("div");
    preview.className = "sb-parallel-preview hidden";
    preview.setAttribute("data-stream-parallel-preview", "");
    preview.setAttribute("data-preview-member", "");

    const previewHead = doc.createElement("div");
    previewHead.className = "sb-parallel-preview-head";

    const previewSender = doc.createElement("span");
    previewSender.className = "sb-parallel-preview-sender";

    const previewActivity = doc.createElement("span");
    previewActivity.className = "sb-parallel-preview-activity hidden";

    const previewClose = doc.createElement("button");
    previewClose.className = "sb-parallel-preview-close";
    previewClose.setAttribute("type", "button");
    previewClose.setAttribute("data-parallel-preview-close", "");
    previewClose.setAttribute("aria-label", "收起预览");
    previewClose.textContent = "收起";
    previewClose.addEventListener?.("click", () => {
      this.selectParallelPreview(null);
    });

    previewHead.appendChild(previewSender);
    previewHead.appendChild(previewActivity);
    previewHead.appendChild(previewClose);

    const previewBody = doc.createElement("div");
    previewBody.className = "sb-parallel-preview-body prose";

    preview.appendChild(previewHead);
    preview.appendChild(previewBody);

    wrap.appendChild(bar);
    wrap.appendChild(preview);
    this.slotContainer.appendChild(wrap);

    this._parallelView = {
      wrap,
      barEl: bar,
      prefixEl: prefix,
      listEl: list,
      previewEl: preview,
      previewSenderEl: previewSender,
      previewActivityEl: previewActivity,
      previewCloseBtn: previewClose,
      previewBodyEl: previewBody,
      previewTextNode: null,
      renderedBarSig: null,
      renderedPreviewMemberId: null,
      renderedPreviewLabel: null,
      renderedPreviewActivity: null,
      renderedPreviewText: null,
    };
    return this._parallelView;
  }

  _removeParallelDom() {
    if (this._parallelView?.wrap && this._parallelView.wrap.parentNode) {
      this._parallelView.wrap.parentNode.removeChild(this._parallelView.wrap);
    }
    this._parallelView = null;
    this._selectedParallelMemberId = null;
  }

  _renderParallel(parallelList) {
    if (!parallelList || parallelList.length === 0) {
      this._removeParallelDom();
      return;
    }

    if (
      this._selectedParallelMemberId &&
      !parallelList.some((rec) => rec.memberId === this._selectedParallelMemberId)
    ) {
      this._selectedParallelMemberId = null;
    }

    const view = this._ensureParallelDom();
    const doc = this._requireDoc();

    const prefixText =
      parallelList.length >= 2 ? `并行执行中（${parallelList.length}）：` : "后台执行中：";
    const chipEntries = parallelList.map((rec) => ({
      rec,
      shortStatus: formatParallelMemberStatus(rec),
      selected: this._selectedParallelMemberId === rec.memberId,
    }));
    const barSig =
      prefixText +
      "|" +
      chipEntries
        .map((e) => `${e.rec.memberId}:${e.rec.label}:${e.shortStatus}:${e.selected ? 1 : 0}`)
        .join(",");

    if (view.renderedBarSig !== barSig) {
      view.prefixEl.textContent = prefixText;
      while (view.listEl.childNodes.length > 0) {
        view.listEl.removeChild(view.listEl.childNodes[0]);
      }
      for (let i = 0; i < chipEntries.length; i++) {
        const { rec, shortStatus, selected } = chipEntries[i];
        if (i > 0) {
          const sep = doc.createElement("span");
          sep.className = "sb-parallel-sep";
          sep.setAttribute("aria-hidden", "true");
          sep.textContent = "·";
          view.listEl.appendChild(sep);
        }
        const chip = doc.createElement("button");
        chip.className = selected ? "sb-parallel-chip is-selected" : "sb-parallel-chip";
        chip.setAttribute("type", "button");
        chip.setAttribute("data-parallel-member", rec.memberId);
        chip.setAttribute("aria-expanded", selected ? "true" : "false");
        const fullAct = normalizeStreamingActivity(rec.activity);
        chip.setAttribute("title", fullAct ? `${rec.label}：${fullAct}` : `${rec.label} ${shortStatus}`);

        const nameEl = doc.createElement("span");
        nameEl.className = "sb-parallel-chip-name";
        nameEl.textContent = rec.label;

        const stateEl = doc.createElement("span");
        stateEl.className = "sb-parallel-chip-state";
        stateEl.textContent = shortStatus;

        chip.appendChild(nameEl);
        chip.appendChild(stateEl);
        const memberIdCopy = rec.memberId;
        chip.addEventListener?.("click", () => {
          this.toggleParallelPreview(memberIdCopy);
        });
        view.listEl.appendChild(chip);
      }
      view.renderedBarSig = barSig;
    }

    const selectedRec = this._selectedParallelMemberId
      ? parallelList.find((rec) => rec.memberId === this._selectedParallelMemberId) || null
      : null;

    if (!selectedRec) {
      setNodeHidden(view.previewEl, true);
      view.previewEl.setAttribute("data-preview-member", "");
      if (view.renderedPreviewMemberId !== null) {
        view.renderedPreviewMemberId = null;
        view.renderedPreviewLabel = null;
        view.renderedPreviewActivity = null;
        view.renderedPreviewText = null;
        view.previewTextNode = null;
        view.previewBodyEl.textContent = "";
      }
      return;
    }

    const previewWasAtBottom = isContainerNearBottom(view.previewEl, 40);
    setNodeHidden(view.previewEl, false);
    if (view.renderedPreviewMemberId !== selectedRec.memberId) {
      view.previewEl.setAttribute("data-preview-member", selectedRec.memberId);
      view.renderedPreviewMemberId = selectedRec.memberId;
      view.renderedPreviewLabel = null;
      view.renderedPreviewActivity = null;
      view.renderedPreviewText = null;
      view.previewTextNode = null;
    }

    if (view.renderedPreviewLabel !== selectedRec.label) {
      view.previewSenderEl.textContent = selectedRec.label;
      view.renderedPreviewLabel = selectedRec.label;
    }

    const act = normalizeStreamingActivity(selectedRec.activity);
    if (view.renderedPreviewActivity !== act) {
      view.previewActivityEl.textContent = act;
      if (act) view.previewActivityEl.setAttribute("title", act);
      setNodeHidden(view.previewActivityEl, !act);
      view.renderedPreviewActivity = act;
    }

    const displayText = stripStreamingProtocolTail(selectedRec.text);
    const hasVisibleText = displayText.trim().length > 0;
    const bodyKey = hasVisibleText ? `t:${displayText}` : `e:${act || "就绪"}`;
    if (view.renderedPreviewText !== bodyKey) {
      if (hasVisibleText) {
        view.previewBodyEl.classList?.remove?.("is-empty");
        view.previewTextNode = this._renderTextIntoContainer(
          view.previewBodyEl,
          view.previewTextNode,
          displayText,
          { isStreaming: selectedRec.active, memberId: selectedRec.memberId },
        );
      } else {
        view.previewBodyEl.classList?.add?.("is-empty");
        view.previewTextNode = null;
        view.previewBodyEl.textContent = act || "正在准备输出…";
      }
      view.renderedPreviewText = bodyKey;
      if (previewWasAtBottom && view.previewEl) {
        view.previewEl.scrollTop = view.previewEl.scrollHeight;
      }
    }
  }

  _renderAll() {
    const focus = classifyStreamFocus(this._streams, {
      primaryMemberIds: this._getEffectivePrimaryMemberIds(),
      includeInactive: true,
    });
    this._renderPrimary(focus.primary);
    this._renderParallel(focus.parallel);
    return focus;
  }

  /**
   * Select (or clear with `null`) the single expanded parallel worker preview synchronously.
   */
  selectParallelPreview(memberId) {
    if (this._destroyed) return null;
    const nextId = memberId ? String(memberId) : null;
    const shouldStickBottom =
      this.isNearBottom() && !(this.isScrollSuppressedFn && this.isScrollSuppressedFn());
    this._selectedParallelMemberId = nextId;
    this._renderAll();
    if (shouldStickBottom && this.scrollContainer) {
      this.scrollContainer.scrollTop = this.scrollContainer.scrollHeight;
    }
    return this._selectedParallelMemberId;
  }

  /**
   * Toggle a parallel worker chip: expands it exclusively, switches from another,
   * or collapses if already selected.
   */
  toggleParallelPreview(memberId) {
    const target = memberId ? String(memberId) : null;
    if (!target || this._selectedParallelMemberId === target) {
      return this.selectParallelPreview(null);
    }
    return this.selectParallelPreview(target);
  }

  /**
   * Synchronously flush all queued stream updates into the converged focus / parallel DOM.
   * Respects sticky bottom scroll behavior.
   */
  flush() {
    if (this._destroyed) return 0;
    this._cancelPendingSchedule();
    if (this._dirty.size === 0) return 0;

    const shouldStickBottom =
      this.isNearBottom() && !(this.isScrollSuppressedFn && this.isScrollSuppressedFn());

    const dirtyCount = this._dirty.size;
    this._dirty.clear();
    this._renderAll();
    this._flushCount++;
    this._lastFlushAt = this._now();

    if (shouldStickBottom && this.scrollContainer) {
      this.scrollContainer.scrollTop = this.scrollContainer.scrollHeight;
    }
    return dirtyCount;
  }

  /**
   * Immediately flush pending deltas synchronously, bypassing the reading-cadence throttle.
   */
  flushNow() {
    return this.flush();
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
    if (this._dirty.size === 0) {
      this._cancelPendingSchedule();
    }

    if (replaceWithNode) {
      const primaryEl =
        this._primaryView && this._primaryView.memberId === id ? this._primaryView.row : null;
      if (primaryEl && primaryEl.parentNode) {
        primaryEl.parentNode.insertBefore(replaceWithNode, primaryEl);
        primaryEl.parentNode.removeChild(primaryEl);
        this._primaryView = null;
      } else if (this._parallelView?.wrap && this._parallelView.wrap.parentNode === this.slotContainer) {
        this.slotContainer.insertBefore(replaceWithNode, this._parallelView.wrap);
      } else {
        this.slotContainer.appendChild(replaceWithNode);
      }
      this._streams.delete(id);
      if (this._selectedParallelMemberId === id) {
        this._selectedParallelMemberId = null;
      }
      if (this._streams.size === 0) {
        this._lastFlushAt = 0;
      }
      this._renderAll();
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

    this._renderAll();
    this._lastFlushAt = this._now();
    if (shouldStickBottom && this.scrollContainer) {
      this.scrollContainer.scrollTop = this.scrollContainer.scrollHeight;
    }
    return this.getBubbleElement(id);
  }

  /**
   * Alias for seamless handoff from streaming bubble to a final persisted message node.
   */
  commitToMessage(memberId, finalNode) {
    return this.finalize(memberId, { replaceWithNode: finalNode });
  }

  /**
   * Synchronously remove `memberId` from the converged stream area without touching historical nodes.
   */
  remove(memberId) {
    const id = String(memberId || "");
    if (!id) return;
    this._dirty.delete(id);
    this._streams.delete(id);
    if (this._selectedParallelMemberId === id) {
      this._selectedParallelMemberId = null;
    }
    if (this._streams.size === 0) {
      this._cancelPendingSchedule();
      this._lastFlushAt = 0;
    }
    if (!this._destroyed) {
      this._renderAll();
    }
  }

  /**
   * Alias for `remove(memberId)` — synchronously clears a member's stream state and DOM.
   */
  clearMember(memberId) {
    return this.remove(memberId);
  }

  clearAll() {
    this._cancelPendingSchedule();
    this._dirty.clear();
    this._streams.clear();
    this._lastFlushAt = 0;
    this._removePrimaryDom();
    this._removeParallelDom();
  }

  destroy() {
    this.clearAll();
    this._destroyed = true;
  }
}

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  const exportsObj = {
    DEFAULT_FLUSH_INTERVAL_MS,
    StreamBubbleController,
    isContainerNearBottom,
    normalizeStreamingActivity,
    stripStreamingProtocolTail,
    classifyStreamFocus,
    formatParallelMemberStatus,
  };
  Object.assign(ns, exportsObj);
  ns.streamBubble = exportsObj;
}
