/**
 * Fine-grained SSE Delta Event Bus.
 *
 * Replaces full-chat `chat_updated` broadcasts with scoped, coalesced incremental
 * events (`turn_stream`, `member_progress`, `message_appended`, `message_updated`,
 * `chat_meta_delta`) while preserving backwards compatibility for legacy clients.
 *
 * Zero external dependencies — pure Node 22 ESM.
 */

export const DEFAULT_COALESCE_WINDOW_MS = 32;
export const DEFAULT_SOFT_BACKPRESSURE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_BACKPRESSURE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_BACKPRESSURE_GRACE_MS = 10_000;
export const DEFAULT_MAX_COALESCE_BYTES = 64 * 1024;

/**
 * Shared backpressure controller for SSE response streams.
 *
 * Distinguishes transient write bursts (e.g. a single large frame or short burst
 * above `softBytes` that drains promptly) from genuinely stalled/dead clients
 * (stuck above `softBytes` for >= `graceMs` without emitting `drain`, or exceeding
 * the absolute OOM `hardBytes` ceiling).
 */
export function createSseBackpressureController({
  softBytes = DEFAULT_SOFT_BACKPRESSURE_BYTES,
  hardBytes = DEFAULT_MAX_BACKPRESSURE_BYTES,
  graceMs = DEFAULT_BACKPRESSURE_GRACE_MS,
  disconnectOnHard = true,
  nowFn = () => Date.now(),
  logger = null,
  tag = "sse",
} = {}) {
  const states = new WeakMap();
  const resolvedHard = Number.isFinite(Number(hardBytes)) && Number(hardBytes) > 0
    ? Number(hardBytes)
    : DEFAULT_MAX_BACKPRESSURE_BYTES;
  const rawSoft = Number(softBytes);
  const resolvedSoft =
    Number.isFinite(rawSoft) && rawSoft > 0 && rawSoft < resolvedHard
      ? rawSoft
      : Math.min(DEFAULT_SOFT_BACKPRESSURE_BYTES, Math.floor(resolvedHard * 0.5));
  const resolvedGrace = Number.isFinite(Number(graceMs)) && Number(graceMs) >= 0
    ? Number(graceMs)
    : DEFAULT_BACKPRESSURE_GRACE_MS;

  const getState = (res) => {
    let st = states.get(res);
    if (!st) {
      st = { backpressureSince: 0, drainHandler: null };
      states.set(res, st);
    }
    return st;
  };

  const clearDrain = (res, st) => {
    if (!st) return;
    st.backpressureSince = 0;
    if (st.drainHandler && res) {
      const detach = res.off || res.removeListener;
      if (typeof detach === "function") {
        try {
          detach.call(res, "drain", st.drainHandler);
        } catch {
          // Ignore detach failure
        }
      }
      st.drainHandler = null;
    }
  };

  const armDrain = (res, st, now) => {
    if (st.backpressureSince === 0) {
      st.backpressureSince = now;
    }
    if (!st.drainHandler && typeof res?.once === "function") {
      const onDrain = () => {
        st.drainHandler = null;
        st.backpressureSince = 0;
      };
      st.drainHandler = onDrain;
      try {
        res.once("drain", onDrain);
      } catch {
        st.drainHandler = null;
      }
    }
  };

  const check = (res, { droppable = false, clientId = "" } = {}) => {
    if (!res || res.destroyed || res.writableEnded) {
      clearDrain(res, states.get(res));
      return { action: "dead", queuedBytes: 0, stalledMs: 0, reason: "stream_closed" };
    }
    const now = nowFn();
    const queuedBytes = Number(res.writableLength || 0);
    const st = getState(res);

    if (queuedBytes <= resolvedSoft) {
      if (st.backpressureSince !== 0 || st.drainHandler) {
        clearDrain(res, st);
      }
      return { action: "write", queuedBytes, stalledMs: 0, reason: "" };
    }

    if (queuedBytes > resolvedHard) {
      const stalledMs = st.backpressureSince > 0 ? Math.max(0, now - st.backpressureSince) : 0;
      clearDrain(res, st);
      if (disconnectOnHard) {
        return {
          action: "disconnect",
          queuedBytes,
          stalledMs,
          reason: "hard_backpressure_limit",
          logMessage: `[${tag}] disconnecting client ${clientId || "unknown"}: reason=hard_backpressure_limit queuedBytes=${queuedBytes} softBytes=${resolvedSoft} hardBytes=${resolvedHard} stalledMs=${stalledMs}`,
        };
      }
      return { action: "drop", queuedBytes, stalledMs, reason: "hard_backpressure_limit", logMessage: "" };
    }

    // Soft zone: resolvedSoft < queuedBytes <= resolvedHard
    armDrain(res, st, now);
    const stalledMs = Math.max(0, now - st.backpressureSince);
    if (disconnectOnHard && stalledMs >= resolvedGrace) {
      clearDrain(res, st);
      return {
        action: "disconnect",
        queuedBytes,
        stalledMs,
        reason: "sustained_backpressure",
        logMessage: `[${tag}] disconnecting client ${clientId || "unknown"}: reason=sustained_backpressure queuedBytes=${queuedBytes} softBytes=${resolvedSoft} hardBytes=${resolvedHard} graceMs=${resolvedGrace} stalledMs=${stalledMs}`,
      };
    }

    if (droppable) {
      return { action: "drop", queuedBytes, stalledMs, reason: "soft_backpressure_drop", logMessage: "" };
    }
    return { action: "write", queuedBytes, stalledMs, reason: "", logMessage: "" };
  };

  const afterWrite = (res) => {
    if (!res || res.destroyed || res.writableEnded) return;
    const queuedBytes = Number(res.writableLength || 0);
    if (queuedBytes > resolvedSoft) {
      armDrain(res, getState(res), nowFn());
    }
  };

  const reset = (res) => {
    const st = states.get(res);
    if (st) clearDrain(res, st);
  };

  return {
    softBytes: resolvedSoft,
    hardBytes: resolvedHard,
    graceMs: resolvedGrace,
    check,
    afterWrite,
    reset,
    isBackpressured(res) {
      const st = states.get(res);
      return Boolean(st && st.backpressureSince > 0) || Number(res?.writableLength || 0) > resolvedSoft;
    },
  };
}

function isPlainObject(v) { return Boolean(v) && typeof v === "object" && !Array.isArray(v); }
function deepEqual(a, b, depth = 0) {
  if (Object.is(a, b)) return true;
  if (depth > 8 || !a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i], depth + 1));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k], depth + 1));
}
function cloneSafe(v) {
  if (v === null || v === undefined || typeof v !== "object") return v;
  try { return structuredClone(v); } catch { return JSON.parse(JSON.stringify(v)); }
}
function normalizeChatIdSet(chatIds) {
  const out = new Set();
  if (!Array.isArray(chatIds) && !(chatIds instanceof Set)) return out;
  for (const raw of chatIds) { const id = String(raw || "").trim(); if (id) out.add(id); }
  return out;
}

function estimateObjectBytesFast(chatObj) {
  const pre = Number(chatObj._estimatedJsonBytes || chatObj._byteSize || chatObj.byteSize || 0);
  if (Number.isFinite(pre) && pre > 0) return Math.floor(pre);
  let bytes = 256 + (typeof chatObj.title === "string" ? chatObj.title.length * 2 : 0);
  const tl = Array.isArray(chatObj.timeline) ? chatObj.timeline : null;
  if (tl && tl.length > 0) {
    const limit = Math.min(tl.length, 128);
    const step = tl.length > limit ? tl.length / limit : 1;
    let sampleBytes = 0;
    for (let s = 0; s < limit; s++) {
      const m = tl[Math.floor(s * step)];
      if (!m || typeof m !== "object") continue;
      sampleBytes += 160 + (m.content?.length || 0) + (m.text?.length || 0) + (m.thinking?.length || 0) + (m.summary?.length || 0) + (m.output?.length || 0);
      if (Array.isArray(m.workLog) && m.workLog.length > 0) {
        const wLen = m.workLog.length;
        const wLim = Math.min(wLen, 16);
        let wBytes = wLen * 120;
        let wStr = 0;
        for (let w = 0; w < wLim; w++) {
          const wi = m.workLog[w];
          if (wi) wStr += (wi.label?.length || 0) + (wi.target?.length || 0) + (wi.outputPreview?.length || 0) + (wi.fullOutput?.length || 0) + (wi.rawCommand?.length || 0);
        }
        sampleBytes += wBytes + (wLim < wLen ? Math.round((wStr / wLim) * wLen) : wStr);
      }
    }
    bytes += Math.round((sampleBytes / limit) * tl.length);
  }
  if (Array.isArray(chatObj.members)) {
    for (const mem of chatObj.members) {
      if (!mem) continue;
      bytes += 220 + (mem.label?.length || 0) + (mem.currentTask?.length || 0) + (Array.isArray(mem.runtime?.liveWorkLog) ? mem.runtime.liveWorkLog.length * 160 : 0);
    }
  }
  if (Array.isArray(chatObj.resources)) bytes += chatObj.resources.length * 180;
  if (Array.isArray(chatObj.checkpoints)) bytes += chatObj.checkpoints.length * 180;
  return bytes;
}

function formatSseFrame(eventName, data) { return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`; }
function roundPct(value) { return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0; }
export function computeWorkLogPatch(prevWorkLog = [], nextWorkLog = []) {
  const prev = Array.isArray(prevWorkLog) ? prevWorkLog : [];
  const next = Array.isArray(nextWorkLog) ? nextWorkLog : [];

  if (prev === next || (prev.length === 0 && next.length === 0)) {
    return { mode: "noop", ops: [], totalLength: next.length };
  }

  // WorkLog was cleared or truncated (e.g. new turn started or sliding window shifted)
  if (next.length < prev.length) {
    return {
      mode: "replace",
      ops: [{ op: "replace", items: cloneSafe(next) }],
      totalLength: next.length,
    };
  }

  const ops = [];
  const sharedLen = prev.length;

  for (let i = 0; i < sharedLen; i++) {
    const pItem = prev[i];
    const nItem = next[i];
    if (deepEqual(pItem, nItem)) continue;

    // If both entries carry non-empty IDs and they diverge, the list was reset/reordered -> replace
    const pId = isPlainObject(pItem) ? String(pItem.id || "").trim() : "";
    const nId = isPlainObject(nItem) ? String(nItem.id || "").trim() : "";
    if (pId && nId && pId !== nId) {
      return {
        mode: "replace",
        ops: [{ op: "replace", items: cloneSafe(next) }],
        totalLength: next.length,
      };
    }

    if (isPlainObject(pItem) && isPlainObject(nItem)) {
      let hasDeletedKey = false;
      for (const k of Object.keys(pItem)) {
        if (!Object.prototype.hasOwnProperty.call(nItem, k)) {
          hasDeletedKey = true;
          break;
        }
      }
      if (hasDeletedKey) {
        ops.push({
          op: "set",
          index: i,
          ...(nId ? { id: nId } : {}),
          item: cloneSafe(nItem),
        });
      } else {
        const patch = {};
        for (const k of Object.keys(nItem)) {
          if (!Object.prototype.hasOwnProperty.call(pItem, k) || !deepEqual(pItem[k], nItem[k])) {
            patch[k] = cloneSafe(nItem[k]);
          }
        }
        ops.push({
          op: "update",
          index: i,
          ...(nId ? { id: nId } : {}),
          patch,
        });
      }
    } else {
      ops.push({
        op: "set",
        index: i,
        item: cloneSafe(nItem),
      });
    }
  }

  for (let i = sharedLen; i < next.length; i++) {
    ops.push({
      op: "append",
      index: i,
      item: cloneSafe(next[i]),
    });
  }

  if (ops.length === 0) {
    return { mode: "noop", ops: [], totalLength: next.length };
  }

  // If almost the entire pre-existing list changed in-place, a full replace is smaller & cleaner
  if (sharedLen >= 4) {
    let existingTouched = 0;
    for (let i = 0; i < ops.length; i++) {
      if (ops[i].op !== "append") existingTouched++;
    }
    if (existingTouched > sharedLen * 0.7) {
      return {
        mode: "replace",
        ops: [{ op: "replace", items: cloneSafe(next) }],
        totalLength: next.length,
      };
    }
  }

  return { mode: "patch", ops, totalLength: next.length };
}

/**
 * Pure helper to apply a patch produced by `computeWorkLogPatch` onto an existing array.
 */
export function applyWorkLogPatch(prevWorkLog = [], patchObj = null) {
  const base = Array.isArray(prevWorkLog) ? prevWorkLog.map((item) => cloneSafe(item)) : [];
  if (!patchObj || typeof patchObj !== "object" || patchObj.mode === "noop") {
    return base;
  }
  const ops = Array.isArray(patchObj.ops) ? patchObj.ops : [];
  if (patchObj.mode === "replace") {
    const replaceOp = ops.find((op) => op && op.op === "replace");
    if (replaceOp && Array.isArray(replaceOp.items)) {
      return cloneSafe(replaceOp.items);
    }
    if (Array.isArray(patchObj.items)) {
      return cloneSafe(patchObj.items);
    }
    return [];
  }
  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    if (op.op === "append") {
      if (Number.isInteger(op.index) && op.index >= 0 && op.index < base.length) {
        base[op.index] = cloneSafe(op.item);
      } else {
        base.push(cloneSafe(op.item));
      }
    } else if (op.op === "set") {
      if (Number.isInteger(op.index) && op.index >= 0) {
        base[op.index] = cloneSafe(op.item);
      }
    } else if (op.op === "update") {
      let targetIdx = Number.isInteger(op.index) ? op.index : -1;
      if (op.id && (targetIdx < 0 || targetIdx >= base.length || base[targetIdx]?.id !== op.id)) {
        const found = base.findIndex((item) => item && item.id === op.id);
        if (found >= 0) targetIdx = found;
      }
      if (targetIdx >= 0 && targetIdx < base.length && isPlainObject(base[targetIdx]) && isPlainObject(op.patch)) {
        base[targetIdx] = { ...base[targetIdx], ...cloneSafe(op.patch) };
      }
    }
  }
  return base;
}

export class SseDeltaBus {
  constructor({
    coalesceWindowMs = DEFAULT_COALESCE_WINDOW_MS,
    maxBackpressureBytes = DEFAULT_MAX_BACKPRESSURE_BYTES,
    softBackpressureBytes = null,
    backpressureGraceMs = DEFAULT_BACKPRESSURE_GRACE_MS,
    maxCoalesceBytes = DEFAULT_MAX_COALESCE_BYTES,
    disconnectOnHardBackpressure = true,
    nowFn = () => Date.now(),
    logger = null,
  } = {}) {
    const winMs = Number(coalesceWindowMs);
    this.coalesceWindowMs = Number.isFinite(winMs) && winMs >= 0 ? winMs : DEFAULT_COALESCE_WINDOW_MS;

    const maxBp = Number(maxBackpressureBytes);
    this.maxBackpressureBytes = Number.isFinite(maxBp) && maxBp > 0 ? maxBp : DEFAULT_MAX_BACKPRESSURE_BYTES;

    const softBp = Number(softBackpressureBytes);
    this.softBackpressureBytes =
      Number.isFinite(softBp) && softBp > 0 && softBp < this.maxBackpressureBytes
        ? softBp
        : Math.min(DEFAULT_SOFT_BACKPRESSURE_BYTES, Math.floor(this.maxBackpressureBytes * 0.5));

    const graceMs = Number(backpressureGraceMs);
    this.backpressureGraceMs =
      Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : DEFAULT_BACKPRESSURE_GRACE_MS;

    const maxCoal = Number(maxCoalesceBytes);
    this.maxCoalesceBytes = Number.isFinite(maxCoal) && maxCoal > 0 ? maxCoal : DEFAULT_MAX_COALESCE_BYTES;
    this.disconnectOnHardBackpressure = Boolean(disconnectOnHardBackpressure);
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();
    this._logger = logger;
    this._backpressure = createSseBackpressureController({
      softBytes: this.softBackpressureBytes,
      hardBytes: this.maxBackpressureBytes,
      graceMs: this.backpressureGraceMs,
      disconnectOnHard: this.disconnectOnHardBackpressure,
      nowFn: this._now,
      logger: this._logger,
      tag: "sse-delta-bus",
    });

    this._clients = new Map(); // clientId -> ClientRecord
    this._streamBuffers = new Map(); // `${chatId}\0${memberId}` -> CoalesceEntry
    this._streamSeqs = new Map(); // `${chatId}\0${memberId}` -> number
    this._lastWorkLogs = new Map(); // `${chatId}\0${memberId}` -> Array
    this._chatFullSizeBytes = new Map(); // chatId -> number (cached full `chat_updated` frame bytes)
    this._lastMessageUpdatedAt = new Map(); // chatId -> monotonic ms timestamp for message update dirty signals

    this._stats = {
      deltaBytesSent: 0,
      legacyBytesSent: 0,
      legacyEquivalentBytes: 0,
      coalescedFrames: 0,
      turnStreamChunksReceived: 0,
      turnStreamFramesSent: 0,
      deltaEventsSent: 0,
      legacyEventsSent: 0,
      backpressureDrops: 0,
      backpressureDisconnects: 0,
      backpressureHardDisconnects: 0,
      backpressureSustainedDisconnects: 0,
      writeErrors: 0,
    };
  }

  static computeWorkLogPatch(prevWorkLog, nextWorkLog) {
    return computeWorkLogPatch(prevWorkLog, nextWorkLog);
  }

  static applyWorkLogPatch(prevWorkLog, patch) {
    return applyWorkLogPatch(prevWorkLog, patch);
  }

  computeWorkLogPatch(prevWorkLog, nextWorkLog) {
    return computeWorkLogPatch(prevWorkLog, nextWorkLog);
  }

  applyWorkLogPatch(prevWorkLog, patch) {
    return applyWorkLogPatch(prevWorkLog, patch);
  }

  /**
   * Register an SSE response stream.
   * When `activeChatIds` is omitted or empty `[]`, the client is treated as an
   * unfocused (wildcard) subscriber that receives events for all chats until
   * `setClientFocus()` narrows its scope.
   */
  registerClient(clientId, res, { activeChatIds = [], supportsDelta = true, scope = "full" } = {}) {
    const id = String(clientId || "").trim();
    if (!id) throw new Error("registerClient requires a non-empty clientId");
    if (!res || typeof res.write !== "function") {
      throw new Error("registerClient requires a writable response object");
    }

    if (this._clients.has(id)) {
      this.unregisterClient(id);
    }

    const focusSet = normalizeChatIdSet(activeChatIds);
    const hasWildcard = focusSet.has("*");
    if (hasWildcard) focusSet.clear();
    const normScope = scope === "light" || scope === "list" ? scope : "full";

    const record = {
      id,
      res,
      supportsDelta: Boolean(supportsDelta),
      scope: normScope,
      activeChatIds: focusSet,
      focusDeclared: !hasWildcard && focusSet.size > 0,
      registeredAt: this._now(),
      bytesSent: 0,
      framesSent: 0,
      droppedFrames: 0,
      _cleanup: null,
    };

    if (typeof res.once === "function") {
      const onGone = () => {
        if (this._clients.get(id) === record) {
          this.unregisterClient(id);
        }
      };
      record._cleanup = onGone;
      try {
        res.once("close", onGone);
        res.once("error", onGone);
      } catch {
        record._cleanup = null;
      }
    }

    this._clients.set(id, record);
    return {
      clientId: id,
      supportsDelta: record.supportsDelta,
      scope: record.scope,
      activeChatIds: Array.from(record.activeChatIds),
      focusDeclared: record.focusDeclared,
    };
  }

  setClientScope(clientId, scope = "full") {
    const record = this._clients.get(String(clientId || "").trim());
    if (!record) return false;
    record.scope = scope === "light" || scope === "list" ? scope : "full";
    return true;
  }

  emitQuietClock({ revision = 0, ts = this._now(), event = "sync_tick" } = {}) {
    const targets = [];
    for (const client of this._clients.values()) {
      if (client.scope === "light" || client.scope === "list") targets.push(client);
    }
    if (targets.length === 0) return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    const frame = formatSseFrame(event, { revision: Number(revision) || 0, ts, quiet: true });
    return this._writeFrameToTargets(targets, frame, { droppable: true, isLegacy: false });
  }

  unregisterClient(clientId) {
    const id = String(clientId || "").trim();
    const record = this._clients.get(id);
    if (!record) return false;
    this._clients.delete(id);
    this._backpressure.reset(record.res);
    if (record._cleanup && record.res) {
      const detach = record.res.off || record.res.removeListener;
      if (typeof detach === "function") {
        try {
          detach.call(record.res, "close", record._cleanup);
          detach.call(record.res, "error", record._cleanup);
        } catch {
          // Ignore detach failure on closed stream
        }
      }
    }
    return true;
  }

  /**
   * Update the set of chatIds actively viewed by a client (main view / split pane).
   * - Passing `null` or `["*"]` resets the client to unfocused wildcard mode.
   * - Passing `[]` explicitly declares no chats are currently focused (still receives `chat_meta_delta`).
   */
  setClientFocus(clientId, chatIds) {
    const id = String(clientId || "").trim();
    const record = this._clients.get(id);
    if (!record) return false;

    if (chatIds === null || chatIds === undefined) {
      record.activeChatIds.clear();
      record.focusDeclared = false;
      return true;
    }

    const focusSet = normalizeChatIdSet(chatIds);
    if (focusSet.has("*")) {
      record.activeChatIds.clear();
      record.focusDeclared = false;
      return true;
    }

    record.activeChatIds = focusSet;
    record.focusDeclared = true;
    return true;
  }

  setChatFullSizeEstimate(chatId, bytesOrChatPayload) {
    const cleanChatId = String(chatId || "").trim();
    if (!cleanChatId) return 0;
    let bytes = 0;
    if (typeof bytesOrChatPayload === "number" && Number.isFinite(bytesOrChatPayload) && bytesOrChatPayload > 0) {
      bytes = Math.floor(bytesOrChatPayload);
    } else if (bytesOrChatPayload && typeof bytesOrChatPayload === "object") {
      const chatObj = bytesOrChatPayload.chat && !bytesOrChatPayload.id ? bytesOrChatPayload.chat : bytesOrChatPayload;
      bytes = estimateObjectBytesFast(chatObj);
    }
    if (bytes > 0) this._chatFullSizeBytes.set(cleanChatId, bytes);
    return bytes;
  }

  _streamKey(chatId, memberId) {
    return `${String(chatId || "").trim()}\0${String(memberId || "").trim()}`;
  }

  _countDeltaClients() {
    let count = 0;
    for (const client of this._clients.values()) {
      if (client.supportsDelta) count++;
    }
    return count;
  }

  _isClientInterestedInChat(client, chatId) {
    if (!client.supportsDelta) return false;
    if (!client.focusDeclared) return true;
    return client.activeChatIds.has(chatId);
  }

  isClientInterestedInChat(clientId, chatId) {
    const id = String(clientId || "").trim();
    const cleanChatId = String(chatId || "").trim();
    if (!id || !cleanChatId) return false;
    const client = this._clients.get(id);
    if (!client) return false;
    return this._isClientInterestedInChat(client, cleanChatId);
  }

  /**
   * Send a single SSE event directly to a specific registered client using the
   * shared write & backpressure pipeline without affecting other clients.
   */
  sendToClient(clientId, eventName, payload, { droppable = false } = {}) {
    const id = String(clientId || "").trim();
    const cleanEvent = String(eventName || "").trim();
    if (!id || !cleanEvent) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0, dropped: 0 };
    }
    const client = this._clients.get(id);
    if (!client) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0, dropped: 0 };
    }
    const frame = formatSseFrame(cleanEvent, payload);
    const res = this._writeFrameToTargets([client], frame, {
      droppable: Boolean(droppable),
      isLegacy: false,
    });
    if (res.recipients > 0) {
      this._stats.deltaEventsSent++;
      if (cleanEvent === "turn_stream") {
        this._stats.turnStreamFramesSent++;
      }
    }
    return res;
  }

  _resolveEquivalentFullBytes(chatId, explicitBytes) {
    const explicit = Number(explicitBytes);
    if (Number.isFinite(explicit) && explicit > 0) {
      return Math.floor(explicit);
    }
    return this._chatFullSizeBytes.get(chatId) || 0;
  }

  _writeFrameToTargets(targets, frameText, { droppable = false, isLegacy = false, trackBytes = true } = {}) {
    if (!targets.length) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0, dropped: 0 };
    }
    const frameBytes = Buffer.byteLength(frameText, "utf8");
    let recipients = 0;
    let bytesSent = 0;
    let dropped = 0;

    for (const client of targets) {
      const res = client.res;
      const decision = this._backpressure.check(res, {
        droppable,
        clientId: `${client.id}(delta=${client.supportsDelta ? 1 : 0})`,
      });
      if (decision.action === "dead") {
        this.unregisterClient(client.id);
        continue;
      }
      if (decision.action === "disconnect") {
        this._stats.backpressureDrops++;
        this._stats.backpressureDisconnects++;
        if (decision.reason === "hard_backpressure_limit") {
          this._stats.backpressureHardDisconnects++;
        } else if (decision.reason === "sustained_backpressure") {
          this._stats.backpressureSustainedDisconnects++;
        }
        client.droppedFrames++;
        dropped++;
        // Unregister and destroy BEFORE logging to prevent re-entrant logger->broadcastSse("log") loops.
        this.unregisterClient(client.id);
        try {
          res.destroy?.();
        } catch {
          // Ignore destroy error
        }
        if (decision.logMessage) {
          this._logger?.warn?.(decision.logMessage);
        }
        continue;
      }
      if (decision.action === "drop") {
        this._stats.backpressureDrops++;
        client.droppedFrames++;
        dropped++;
        continue;
      }

      try {
        res.write(frameText);
        this._backpressure.afterWrite(res);
        recipients++;
        bytesSent += frameBytes;
        client.bytesSent += frameBytes;
        client.framesSent++;
      } catch (err) {
        this._stats.writeErrors++;
        this._logger?.warn?.(`[sse-delta-bus] write failed for client ${client.id}: ${err?.message || err}`);
        this.unregisterClient(client.id);
      }
    }

    if (trackBytes && bytesSent > 0) {
      if (isLegacy) {
        this._stats.legacyBytesSent += bytesSent;
      } else {
        this._stats.deltaBytesSent += bytesSent;
      }
    }

    return { recipients, bytesSent, frameBytes, dropped };
  }

  hasRegisteredResponse(res) {
    if (!res) return false;
    for (const client of this._clients.values()) {
      if (client.res === res) return true;
    }
    return false;
  }

  /**
   * Write a pre-formatted SSE frame to registered clients using the unified
   * soft/hard/grace backpressure controller and metrics.
   */
  writeRawToAll(frameText, { droppable = false, isLegacy = false, trackBytes = false, filter = null } = {}) {
    if (this._clients.size === 0) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0, dropped: 0, handledResponses: new Set() };
    }
    const targets = [];
    const handledResponses = new Set();
    for (const client of this._clients.values()) {
      handledResponses.add(client.res);
      if (typeof filter === "function" && !filter(client)) continue;
      targets.push(client);
    }
    const res = this._writeFrameToTargets(targets, frameText, { droppable, isLegacy, trackBytes });
    return { ...res, handledResponses };
  }

  _accountLegacyEquivalent(chatId, explicitBytes, deltaClientCohortSize) {
    if (deltaClientCohortSize <= 0) return 0;
    const perClientFullBytes = this._resolveEquivalentFullBytes(chatId, explicitBytes);
    if (perClientFullBytes <= 0) return 0;
    const equiv = perClientFullBytes * deltaClientCohortSize;
    this._stats.legacyEquivalentBytes += equiv;
    return equiv;
  }

  /**
   * Emit streaming text / thinking / activity deltas for a member turn.
   * Coalesces rapid chunks for the same `(chatId, memberId)` within `coalesceWindowMs` (default 32ms)
   * into a single `event: turn_stream` frame while preserving exact order and sequence numbers.
   */
  emitTurnStream({
    chatId,
    memberId,
    seq,
    textDelta = "",
    thinkingDelta = "",
    activity = "",
    startedAt = 0,
    reset = false,
    turnId = "",
    equivalentFullChatBytes = 0,
  } = {}) {
    const cleanChatId = String(chatId || "").trim();
    const cleanMemberId = String(memberId || "").trim();
    if (!cleanChatId || !cleanMemberId) {
      return { queued: false, flushed: false, bytesSent: 0, recipients: 0 };
    }

    const text = typeof textDelta === "string" ? textDelta : String(textDelta ?? "");
    const thinking = typeof thinkingDelta === "string" ? thinkingDelta : String(thinkingDelta ?? "");
    const act = typeof activity === "string" ? activity : String(activity ?? "");
    const resolvedStartedAt = Number.isFinite(Number(startedAt)) && Number(startedAt) > 0 ? Number(startedAt) : 0;
    const isReset = Boolean(reset);

    if (!text && !thinking && !act && !isReset) {
      return { queued: false, flushed: false, bytesSent: 0, recipients: 0 };
    }

    const key = this._streamKey(cleanChatId, cleanMemberId);

    // If a new reset arrives while previous deltas are still buffered, flush the prior segment first
    if (isReset && this._streamBuffers.has(key)) {
      this._flushStreamKey(key);
    }

    const prevSeq = this._streamSeqs.get(key) || 0;
    const resolvedSeq = Number.isFinite(Number(seq)) ? Number(seq) : prevSeq + 1;
    this._streamSeqs.set(key, resolvedSeq);
    this._stats.turnStreamChunksReceived++;

    let buf = this._streamBuffers.get(key);
    if (!buf) {
      buf = {
        key,
        chatId: cleanChatId,
        memberId: cleanMemberId,
        seq: resolvedSeq,
        firstSeq: resolvedSeq,
        textDelta: text,
        thinkingDelta: thinking,
        activity: act,
        startedAt: resolvedStartedAt,
        reset: isReset,
        turnId: String(turnId || "").trim(),
        chunks: 1,
        bufferedBytes: Buffer.byteLength(text, "utf8") + Buffer.byteLength(thinking, "utf8"),
        equivalentFullChatBytes: Number(equivalentFullChatBytes) || 0,
        updatedAt: this._now(),
        timer: null,
      };
      this._streamBuffers.set(key, buf);
    } else {
      buf.seq = resolvedSeq;
      if (text) {
        buf.textDelta += text;
        buf.bufferedBytes += Buffer.byteLength(text, "utf8");
      }
      if (thinking) {
        buf.thinkingDelta += thinking;
        buf.bufferedBytes += Buffer.byteLength(thinking, "utf8");
      }
      if (act) buf.activity = act;
      if (resolvedStartedAt > 0) buf.startedAt = resolvedStartedAt;
      if (turnId) buf.turnId = String(turnId).trim();
      if (Number(equivalentFullChatBytes) > buf.equivalentFullChatBytes) {
        buf.equivalentFullChatBytes = Number(equivalentFullChatBytes);
      }
      buf.chunks++;
      buf.updatedAt = this._now();
    }

    if (this.coalesceWindowMs === 0 || buf.bufferedBytes >= this.maxCoalesceBytes) {
      const res = this._flushStreamKey(key);
      return { queued: false, flushed: true, ...res };
    }

    if (!buf.timer) {
      buf.timer = setTimeout(() => {
        buf.timer = null;
        this._flushStreamKey(key);
      }, this.coalesceWindowMs);
      buf.timer.unref?.();
    }

    return { queued: true, flushed: false, seq: resolvedSeq, pendingChunks: buf.chunks };
  }

  _flushStreamKey(key) {
    const buf = this._streamBuffers.get(key);
    if (!buf) return { flushedFrames: 0, bytesSent: 0, recipients: 0 };

    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }
    this._streamBuffers.delete(key);

    if (buf.chunks > 1) {
      this._stats.coalescedFrames += buf.chunks - 1;
    }

    const deltaCohortSize = this._countDeltaClients();
    const targets = [];
    for (const client of this._clients.values()) {
      if (this._isClientInterestedInChat(client, buf.chatId)) {
        targets.push(client);
      }
    }

    if (deltaCohortSize > 0) {
      this._accountLegacyEquivalent(buf.chatId, buf.equivalentFullChatBytes, deltaCohortSize);
    }

    if (targets.length === 0) {
      return { flushedFrames: 0, bytesSent: 0, recipients: 0 };
    }

    const payload = {
      chatId: buf.chatId,
      memberId: buf.memberId,
      firstSeq: buf.firstSeq,
      seq: buf.seq,
      textDelta: buf.textDelta,
      thinkingDelta: buf.thinkingDelta,
      ...(buf.startedAt > 0 ? { startedAt: buf.startedAt } : {}),
      ...(buf.activity ? { activity: buf.activity } : {}),
      ...(buf.reset ? { reset: true } : {}),
      ...(buf.turnId ? { turnId: buf.turnId } : {}),
      ...(buf.chunks > 1 ? { coalesced: buf.chunks } : {}),
      updatedAt: buf.updatedAt,
    };

    const frame = formatSseFrame("turn_stream", payload);
    const writeRes = this._writeFrameToTargets(targets, frame, { droppable: true, isLegacy: false });
    if (writeRes.recipients > 0) {
      this._stats.turnStreamFramesSent++;
      this._stats.deltaEventsSent++;
    }
    return {
      flushedFrames: writeRes.recipients > 0 ? 1 : 0,
      bytesSent: writeRes.bytesSent,
      recipients: writeRes.recipients,
    };
  }

  /**
   * Immediately flush pending coalesced `turn_stream` buffers.
   * - `(chatId, memberId)`: flush that single member stream.
   * - `(chatId)`: flush all member streams in that chat.
   * - `()`: flush all pending streams across all chats.
   */
  flushTurnStream(chatId = "", memberId = "") {
    const cleanChatId = String(chatId || "").trim();
    const cleanMemberId = String(memberId || "").trim();

    if (cleanChatId && cleanMemberId) {
      return this._flushStreamKey(this._streamKey(cleanChatId, cleanMemberId));
    }

    const keysToFlush = [];
    for (const [key, buf] of this._streamBuffers.entries()) {
      if (!cleanChatId || buf.chatId === cleanChatId) {
        keysToFlush.push(key);
      }
    }

    let flushedFrames = 0;
    let bytesSent = 0;
    let recipients = 0;
    for (const key of keysToFlush) {
      const r = this._flushStreamKey(key);
      flushedFrames += r.flushedFrames;
      bytesSent += r.bytesSent;
      recipients += r.recipients;
    }
    return { flushedFrames, bytesSent, recipients };
  }

  /**
   * Emit scoped member runtime progress (busy/status/progress/workLogPatch/planSteps/usage)
   * only to delta clients focused on `chatId` (or unfocused wildcard delta clients).
   * If `workLog` is supplied without `workLogPatch`, diffs automatically against the previous workLog.
   */
  emitMemberProgress({
    chatId,
    memberId,
    busy,
    inTurn,
    startedAt,
    status,
    currentTask,
    lastActivity,
    activity,
    depsWarming,
    verification,
    activeBatchId,
    pendingCount,
    pendingJobs,
    progress,
    workLogPatch,
    workLog,
    planSteps,
    usage,
    updatedAt,
    terminal = false,
    droppable,
    equivalentFullChatBytes = 0,
  } = {}) {
    const cleanChatId = String(chatId || "").trim();
    const cleanMemberId = String(memberId || "").trim();
    if (!cleanChatId || !cleanMemberId) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    let resolvedWorkLogPatch = workLogPatch;
    if (resolvedWorkLogPatch === undefined && Array.isArray(workLog)) {
      const key = this._streamKey(cleanChatId, cleanMemberId);
      const prev = this._lastWorkLogs.get(key) || [];
      const diff = computeWorkLogPatch(prev, workLog);
      this._lastWorkLogs.set(key, cloneSafe(workLog));
      if (diff.mode !== "noop") {
        resolvedWorkLogPatch = diff;
      }
    }
    if (resolvedWorkLogPatch && resolvedWorkLogPatch.mode === "noop") {
      resolvedWorkLogPatch = undefined;
    }

    const deltaCohortSize = this._countDeltaClients();
    if (deltaCohortSize > 0) {
      this._accountLegacyEquivalent(cleanChatId, equivalentFullChatBytes, deltaCohortSize);
    }

    const targets = [];
    for (const client of this._clients.values()) {
      if (this._isClientInterestedInChat(client, cleanChatId)) {
        targets.push(client);
      }
    }
    if (targets.length === 0) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0, workLogPatch: resolvedWorkLogPatch || null };
    }

    const payload = {
      chatId: cleanChatId,
      memberId: cleanMemberId,
      ...(busy !== undefined ? { busy: Boolean(busy) } : {}),
      ...(inTurn !== undefined ? { inTurn: Boolean(inTurn) } : {}),
      ...(startedAt !== undefined ? { startedAt: Number(startedAt) || 0 } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(currentTask !== undefined ? { currentTask: String(currentTask ?? "") } : {}),
      ...(lastActivity !== undefined ? { lastActivity: String(lastActivity ?? "") } : {}),
      ...(activity !== undefined ? { activity: String(activity ?? "") } : {}),
      ...(depsWarming !== undefined ? { depsWarming: Boolean(depsWarming) } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(activeBatchId !== undefined ? { activeBatchId } : {}),
      ...(pendingCount !== undefined ? { pendingCount: Number(pendingCount) || 0 } : {}),
      ...(pendingJobs !== undefined ? { pendingJobs } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(resolvedWorkLogPatch !== undefined ? { workLogPatch: resolvedWorkLogPatch } : {}),
      ...(planSteps !== undefined ? { planSteps } : {}),
      ...(usage !== undefined ? { usage } : {}),
      updatedAt: updatedAt ?? this._now(),
    };

    const isDroppable =
      typeof droppable === "boolean"
        ? droppable
        : !(terminal === true || busy === false || inTurn === false);
    const frame = formatSseFrame("member_progress", payload);
    const res = this._writeFrameToTargets(targets, frame, { droppable: isDroppable, isLegacy: false });
    if (res.recipients > 0) {
      this._stats.deltaEventsSent++;
    }
    return { ...res, workLogPatch: resolvedWorkLogPatch || null };
  }

  /**
   * Emit a single appended timeline message incrementally (`event: message_appended`).
   * Automatically flushes any pending `turn_stream` buffer for the message's sender first
   * to guarantee strict wire ordering.
   */
  emitMessageAppended({
    chatId,
    memberId,
    message,
    updatedAt,
    unreadCount,
    lastMessagePreview,
    equivalentFullChatBytes = 0,
  } = {}) {
    const cleanChatId = String(chatId || "").trim();
    if (!cleanChatId || !message) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    const senderMemberId = String(
      message?.memberId || message?.fromMemberId || message?.sender?.memberId || memberId || "",
    ).trim();
    if (senderMemberId) {
      const streamKey = this._streamKey(cleanChatId, senderMemberId);
      if (this._streamBuffers.has(streamKey)) {
        this._flushStreamKey(streamKey);
      }
    }

    const deltaCohortSize = this._countDeltaClients();
    if (deltaCohortSize > 0) {
      this._accountLegacyEquivalent(cleanChatId, equivalentFullChatBytes, deltaCohortSize);
    }

    const targets = [];
    for (const client of this._clients.values()) {
      if (this._isClientInterestedInChat(client, cleanChatId)) {
        targets.push(client);
      }
    }
    if (targets.length === 0) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    const payload = {
      chatId: cleanChatId,
      message,
      updatedAt: updatedAt ?? this._now(),
      ...(unreadCount !== undefined ? { unreadCount } : {}),
      ...(lastMessagePreview !== undefined ? { lastMessagePreview } : {}),
    };

    const frame = formatSseFrame("message_appended", payload);
    const res = this._writeFrameToTargets(targets, frame, { droppable: false, isLegacy: false });
    if (res.recipients > 0) {
      this._stats.deltaEventsSent++;
    }
    return res;
  }

  /**
   * Emit a patch for an existing message (`event: message_updated`).
   * When `notifyUnfocused` is true, unfocused delta clients receive a lightweight
   * `chat_meta_delta` carrying `{ lastUpdatedMessageId, lastMessageUpdatedAt }`
   * so already-hydrated background panes mark their timeline stale without
   * sending full timeline payloads.
   */
  emitMessageUpdated({
    chatId,
    messageId,
    patch,
    updatedAt,
    equivalentFullChatBytes = 0,
    notifyUnfocused = false,
  } = {}) {
    const cleanChatId = String(chatId || "").trim();
    const cleanMessageId = String(messageId || "").trim();
    if (!cleanChatId || !cleanMessageId || !patch || typeof patch !== "object") {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    const deltaCohortSize = this._countDeltaClients();
    if (deltaCohortSize > 0) {
      this._accountLegacyEquivalent(cleanChatId, equivalentFullChatBytes, deltaCohortSize);
    }

    const targets = [];
    const unfocusedDeltaTargets = [];
    for (const client of this._clients.values()) {
      if (this._isClientInterestedInChat(client, cleanChatId)) {
        targets.push(client);
      } else if (notifyUnfocused && client.supportsDelta) {
        unfocusedDeltaTargets.push(client);
      }
    }
    if (targets.length === 0 && unfocusedDeltaTargets.length === 0) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    const nowTs = this._now();
    const resolvedUpdatedAt = updatedAt ?? nowTs;
    const prevMsgUpdatedAt = this._lastMessageUpdatedAt.get(cleanChatId) || 0;
    const msgUpdatedAt = Math.max(nowTs, prevMsgUpdatedAt + 1);
    this._lastMessageUpdatedAt.set(cleanChatId, msgUpdatedAt);

    let res = { recipients: 0, bytesSent: 0, frameBytes: 0 };
    if (targets.length > 0) {
      const payload = {
        chatId: cleanChatId,
        messageId: cleanMessageId,
        patch,
        updatedAt: resolvedUpdatedAt,
        messageUpdatedAt: msgUpdatedAt,
      };

      const frame = formatSseFrame("message_updated", payload);
      res = this._writeFrameToTargets(targets, frame, { droppable: false, isLegacy: false });
      if (res.recipients > 0) {
        this._stats.deltaEventsSent++;
      }
    }

    if (unfocusedDeltaTargets.length > 0) {
      const metaFrame = formatSseFrame("chat_meta_delta", {
        chatId: cleanChatId,
        patch: {
          lastUpdatedMessageId: cleanMessageId,
          lastMessageUpdatedAt: msgUpdatedAt,
        },
        updatedAt: resolvedUpdatedAt,
      });
      const metaRes = this._writeFrameToTargets(unfocusedDeltaTargets, metaFrame, {
        droppable: false,
        isLegacy: false,
      });
      if (metaRes.recipients > 0) {
        this._stats.deltaEventsSent++;
      }
    }

    return res;
  }

  /**
   * Broadcast a lightweight sidebar/topbar metadata patch to ALL delta clients
   * regardless of active chat focus (`event: chat_meta_delta`, strictly excluding `timeline`).
   *
   * Accepts both canonical `{ chatId, patch: { ... }, updatedAt }` and flat
   * `{ chatId, updatedAt, unreadCount, ... }` payloads defensively.
   */
  emitChatMetaDelta(rawPayload = {}) {
    if (!rawPayload || typeof rawPayload !== "object") {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }
    const cleanChatId = String(rawPayload.chatId || "").trim();
    if (!cleanChatId) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    const STRIP_META_KEYS = new Set([
      "timeline",
      "_summary",
      "timelineCount",
      "checkpointsCount",
      "__proto__",
      "constructor",
      "prototype",
    ]);

    const equivalentFullChatBytes = rawPayload.equivalentFullChatBytes || 0;
    let sourcePatch = null;
    if (isPlainObject(rawPayload.patch)) {
      sourcePatch = rawPayload.patch;
    } else if (rawPayload.patch === undefined) {
      // Defensive compatibility for flat payloads: collect all valid meta fields except envelope keys
      const synthesized = {};
      for (const key of Object.keys(rawPayload)) {
        if (
          key === "chatId" ||
          key === "type" ||
          key === "patch" ||
          key === "equivalentFullChatBytes" ||
          STRIP_META_KEYS.has(key)
        ) {
          continue;
        }
        if (rawPayload[key] !== undefined) {
          synthesized[key] = rawPayload[key];
        }
      }
      sourcePatch = synthesized;
    } else {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    const safePatch = {};
    for (const key of Object.keys(sourcePatch)) {
      if (STRIP_META_KEYS.has(key)) {
        continue;
      }
      if (sourcePatch[key] !== undefined) {
        safePatch[key] = sourcePatch[key];
      }
    }

    if (Object.keys(safePatch).length === 0) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }
    const patchMsgUpdatedAt = Number(safePatch.lastMessageUpdatedAt || 0);
    if (Number.isFinite(patchMsgUpdatedAt) && patchMsgUpdatedAt > 0) {
      const prev = this._lastMessageUpdatedAt.get(cleanChatId) || 0;
      if (patchMsgUpdatedAt > prev) {
        this._lastMessageUpdatedAt.set(cleanChatId, patchMsgUpdatedAt);
      }
    }

    const targets = [];
    for (const client of this._clients.values()) {
      if (client.supportsDelta) targets.push(client);
    }

    if (targets.length > 0) {
      this._accountLegacyEquivalent(cleanChatId, equivalentFullChatBytes, targets.length);
    }
    if (targets.length === 0) {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    const payload = {
      chatId: cleanChatId,
      patch: safePatch,
      updatedAt:
        rawPayload.updatedAt !== undefined
          ? rawPayload.updatedAt
          : safePatch.updatedAt !== undefined
            ? safePatch.updatedAt
            : this._now(),
    };

    const frame = formatSseFrame("chat_meta_delta", payload);
    const res = this._writeFrameToTargets(targets, frame, { droppable: false, isLegacy: false });
    if (res.recipients > 0) {
      this._stats.deltaEventsSent++;
    }
    return res;
  }

  /**
   * Emit a legacy full `chat_updated` payload to non-delta clients (`supportsDelta === false`),
   * to focused delta clients when `{ includeFocusedDelta: true }`, or to all clients when `{ forceAll: true }`.
   *
   * When `{ includeFocusedDelta: true, notifyUnfocusedResync: true }` is set, unfocused delta clients
   * never receive the full `timeline` and instead receive a tiny `chat_meta_delta` carrying `needsResync: true`.
   */
  emitLegacyFullChat(
    chatPayload,
    { forceAll = false, includeFocusedDelta = false, notifyUnfocusedResync = false } = {},
  ) {
    if (!chatPayload || typeof chatPayload !== "object") {
      return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    }

    const isAlreadyWrapped = Boolean(chatPayload.chat && !chatPayload.id);
    const chatObj = isAlreadyWrapped ? chatPayload.chat : chatPayload;
    const chatId = String(chatObj?.id || "").trim();

    const targets = [];
    const unfocusedDeltaTargets = [];
    for (const client of this._clients.values()) {
      const isLightweight = client.scope === "light" || client.scope === "list";
      if (isLightweight && (!chatId || !this._isClientInterestedInChat(client, chatId))) {
        unfocusedDeltaTargets.push(client);
      } else if (forceAll || !client.supportsDelta) {
        targets.push(client);
      } else if (includeFocusedDelta && chatId && this._isClientInterestedInChat(client, chatId)) {
        targets.push(client);
      } else if (includeFocusedDelta && client.supportsDelta) {
        unfocusedDeltaTargets.push(client);
      }
    }

    let fullRes = { recipients: 0, bytesSent: 0, frameBytes: 0 };
    if (targets.length > 0) {
      const frame = formatSseFrame("chat_updated", isAlreadyWrapped ? chatPayload : { chat: chatPayload });
      const frameBytes = Buffer.byteLength(frame, "utf8");
      if (chatId && frameBytes > 0) {
        this._chatFullSizeBytes.set(chatId, frameBytes);
      }
      fullRes = this._writeFrameToTargets(targets, frame, { droppable: false, isLegacy: true });
      if (fullRes.recipients > 0) {
        this._stats.legacyEventsSent++;
      }
    }

    if (unfocusedDeltaTargets.length > 0 && chatId) {
      const metaPatch = {};
      if (chatObj.title !== undefined) metaPatch.title = chatObj.title;
      if (chatObj.status !== undefined) metaPatch.status = chatObj.status;
      if (chatObj.unreadCount !== undefined) metaPatch.unreadCount = chatObj.unreadCount;
      if (chatObj.lastMessagePreview !== undefined) metaPatch.lastMessagePreview = chatObj.lastMessagePreview;
      if (chatObj.updatedAt !== undefined) metaPatch.updatedAt = chatObj.updatedAt;
      if (chatObj.busy !== undefined) metaPatch.busy = chatObj.busy;
      if (chatObj.busyCount !== undefined) metaPatch.busyCount = chatObj.busyCount;
      if (notifyUnfocusedResync) metaPatch.needsResync = true;
      if (Object.keys(metaPatch).length > 0) {
        this._accountLegacyEquivalent(chatId, 0, unfocusedDeltaTargets.length);
        const metaFrame = formatSseFrame("chat_meta_delta", {
          chatId,
          patch: metaPatch,
          updatedAt: chatObj.updatedAt ?? this._now(),
        });
        const metaRes = this._writeFrameToTargets(unfocusedDeltaTargets, metaFrame, {
          droppable: false,
          isLegacy: false,
        });
        if (metaRes.recipients > 0) {
          this._stats.deltaEventsSent++;
        }
      }
    }

    return fullRes;
  }

  /**
   * Send SSE keepalive ping comment to all registered clients.
   */
  broadcastPing() {
    const targets = Array.from(this._clients.values());
    if (targets.length === 0) return { recipients: 0, bytesSent: 0, frameBytes: 0 };
    return this._writeFrameToTargets(targets, ": ping\n\n", { droppable: true, isLegacy: false, trackBytes: false });
  }

  /**
   * Remove cached per-chat state (workLog baselines, sequence counters, size estimates).
   */
  clearChatState(chatId) {
    const cleanChatId = String(chatId || "").trim();
    if (!cleanChatId) return;
    this._chatFullSizeBytes.delete(cleanChatId);
    this._lastMessageUpdatedAt.delete(cleanChatId);
    const prefix = `${cleanChatId}\0`;
    for (const [key, buf] of this._streamBuffers.entries()) {
      if (key.startsWith(prefix)) {
        if (buf.timer) clearTimeout(buf.timer);
        this._streamBuffers.delete(key);
      }
    }
    for (const key of Array.from(this._streamSeqs.keys())) {
      if (key.startsWith(prefix)) this._streamSeqs.delete(key);
    }
    for (const key of Array.from(this._lastWorkLogs.keys())) {
      if (key.startsWith(prefix)) this._lastWorkLogs.delete(key);
    }
  }

  getStats() {
    const { deltaBytesSent, legacyEquivalentBytes } = this._stats;
    const bandwidthSavedPct =
      legacyEquivalentBytes > 0
        ? roundPct(Math.max(0, ((legacyEquivalentBytes - deltaBytesSent) / legacyEquivalentBytes) * 100))
        : 0;

    let deltaClientCount = 0;
    let legacyClientCount = 0;
    let lightClientCount = 0;
    let backpressureActiveClients = 0;
    for (const client of this._clients.values()) {
      if (client.supportsDelta) deltaClientCount++;
      else legacyClientCount++;
      if (client.scope === "light" || client.scope === "list") lightClientCount++;
      if (this._backpressure.isBackpressured(client.res)) backpressureActiveClients++;
    }

    return {
      deltaBytesSent,
      legacyBytesSent: this._stats.legacyBytesSent,
      legacyEquivalentBytes,
      bandwidthSavedPct,
      coalescedFrames: this._stats.coalescedFrames,
      turnStreamChunksReceived: this._stats.turnStreamChunksReceived,
      turnStreamFramesSent: this._stats.turnStreamFramesSent,
      deltaEventsSent: this._stats.deltaEventsSent,
      legacyEventsSent: this._stats.legacyEventsSent,
      backpressureDrops: this._stats.backpressureDrops,
      backpressureDisconnects: this._stats.backpressureDisconnects,
      backpressureHardDisconnects: this._stats.backpressureHardDisconnects,
      backpressureSustainedDisconnects: this._stats.backpressureSustainedDisconnects,
      backpressureActiveClients,
      backpressureSoftBytes: this.softBackpressureBytes,
      backpressureHardBytes: this.maxBackpressureBytes,
      backpressureGraceMs: this.backpressureGraceMs,
      writeErrors: this._stats.writeErrors,
      pendingStreamBuffers: this._streamBuffers.size,
      clientCount: this._clients.size,
      deltaClientCount,
      legacyClientCount,
      lightClientCount,
    };
  }

  dispose() {
    for (const buf of this._streamBuffers.values()) {
      if (buf.timer) {
        clearTimeout(buf.timer);
        buf.timer = null;
      }
    }
    this._streamBuffers.clear();
    for (const clientId of Array.from(this._clients.keys())) {
      this.unregisterClient(clientId);
    }
    this._streamSeqs.clear();
    this._lastWorkLogs.clear();
    this._chatFullSizeBytes.clear();
    this._lastMessageUpdatedAt.clear();
  }
}
