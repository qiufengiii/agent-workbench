/**
 * Lightweight Remote Sync Protocol & Single-Timer Deadline Scheduler.
 *
 * - CursorChangeLog: (baseVersion, changeSequence) delta log with 410 reset
 *   detection and 256 KiB inline payload overflow downgrade.
 * - projectChatListForScope: projects chats for `full`, `light`, or `list`
 *   payload scopes without mutating source objects.
 * - DeadlineScheduler: manages named absolute-timestamp deadlines using at most
 *   one underlying timer pointing to the earliest deadline.
 *
 * Pure Node.js 22+ ESM — zero external dependencies.
 */

import crypto from "node:crypto";

export const DEFAULT_MAX_LOG_ENTRIES = 2000;
export const DEFAULT_MAX_LOG_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_INLINE_BYTES = 256 * 1024;
export const SYNC_SCOPES = Object.freeze(["full", "light", "list"]);

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const LONG_MESSAGE_BODY_KEYS = Object.freeze([
  "text", "content", "body", "thinking", "thinkingText", "streamingText",
  "liveStreamingText", "liveThinkingText", "workLog", "fullOutput",
  "toolOutput", "rawOutput", "attachments",
]);
const USAGE_NUMERIC_KEYS = Object.freeze([
  "inputTokens", "outputTokens", "cachedTokens", "thinkingTokens", "totalTokens",
  "contextTokens", "contextWindowMax", "contextUsagePct", "contextUsageReliable",
  "cumulativeInputTokens", "cumulativeOutputTokens", "cumulativeCachedTokens",
  "cumulativeThinkingTokens", "cumulativeTotalTokens",
]);

function byteLengthOfJson(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export class CursorChangeLog {
  constructor({ maxEntries = DEFAULT_MAX_LOG_ENTRIES, maxAgeMs = DEFAULT_MAX_LOG_AGE_MS, maxInlineBytes = DEFAULT_MAX_INLINE_BYTES, baseVersion = "", nowFn = () => Date.now() } = {}) {
    const cap = Number(maxEntries);
    this.maxEntries = Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : DEFAULT_MAX_LOG_ENTRIES;
    const age = Number(maxAgeMs);
    this.maxAgeMs = Number.isFinite(age) && age > 0 ? age : DEFAULT_MAX_LOG_AGE_MS;
    const maxBytes = Number(maxInlineBytes);
    this.maxInlineBytes = Number.isFinite(maxBytes) && maxBytes >= 1 ? Math.floor(maxBytes) : DEFAULT_MAX_INLINE_BYTES;
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();
    this.baseVersion = typeof baseVersion === "string" && baseVersion.trim()
      ? baseVersion.trim()
      : `bv_${this._now()}_${crypto.randomBytes(6).toString("hex")}`;
    this._sequence = 0;
    this._floorSequence = 0;
    this._entries = [];
  }

  _snapshotCursor() {
    return {
      baseVersion: this.baseVersion,
      changeSequence: this._sequence,
      floorSequence: this._floorSequence,
      earliestSequence: this._entries.length > 0 ? this._entries[0].sequence : this._sequence,
      entryCount: this._entries.length,
    };
  }

  _prune(now = this._now()) {
    let removeCount = 0;
    for (let i = 0; i < this._entries.length; i += 1) {
      if (now - this._entries[i].ts >= this.maxAgeMs) removeCount += 1;
      else break;
    }
    const overflow = this._entries.length - removeCount - this.maxEntries;
    if (overflow > 0) removeCount += overflow;
    if (removeCount > 0) {
      const lastRemoved = this._entries[removeCount - 1];
      if (lastRemoved.sequence > this._floorSequence) this._floorSequence = lastRemoved.sequence;
      this._entries.splice(0, removeCount);
    }
    return removeCount;
  }

  record(change) {
    const now = this._now();
    this._prune(now);
    const sequence = (this._sequence += 1);
    const normalized = change === undefined ? null : change;
    const bytes = byteLengthOfJson(normalized);
    const oversized = bytes > this.maxInlineBytes;
    const revision = normalized && typeof normalized === "object" && Number.isFinite(Number(normalized.revision))
      ? Number(normalized.revision)
      : sequence;
    this._entries.push({
      sequence, ts: now, bytes, oversized, revision,
      change: oversized
        ? {
            sequence, revision, oversized: true, bytes,
            type: normalized && typeof normalized === "object" ? String(normalized.type || "update") : "update",
            chatId: normalized && typeof normalized === "object" ? String(normalized.chatId || "") : "",
          }
        : structuredClone(normalized),
    });
    this._prune(now);
    return { baseVersion: this.baseVersion, changeSequence: sequence, bytes, oversized };
  }

  getCursor() {
    this._prune(this._now());
    return this._snapshotCursor();
  }

  readSince(input = {}) {
    this._prune(this._now());
    const rawCursor = input && typeof input === "object" && input.cursor && typeof input.cursor === "object" ? input.cursor : input;
    const cursor = this._snapshotCursor();
    const reset = (reason) => ({ resetRequired: true, status: 410, reason, cursor });
    if (!rawCursor || typeof rawCursor !== "object") return reset("INVALID_CURSOR");
    const reqBase = typeof rawCursor.baseVersion === "string" ? rawCursor.baseVersion.trim() : "";
    const reqSeq = Number(rawCursor.changeSequence);
    if (!reqBase || !Number.isInteger(reqSeq) || reqSeq < 0) return reset("INVALID_CURSOR");
    if (reqBase !== this.baseVersion) return reset("BASE_VERSION_MISMATCH");
    if (reqSeq > this._sequence) return reset("CURSOR_AHEAD");
    if (reqSeq === this._sequence) {
      return { resetRequired: false, status: 200, upToDate: true, tooLarge: false, notifyRevisionOnly: false, changes: [], totalBytes: 0, cursor };
    }
    if (reqSeq < this._floorSequence) return reset("CURSOR_EXPIRED");

    const matched = this._entries.filter((entry) => entry.sequence > reqSeq);
    let totalBytes = 0;
    let hasOversized = false;
    for (const entry of matched) { totalBytes += entry.bytes; if (entry.oversized) hasOversized = true; }
    const latestRevision = matched.length > 0 ? matched[matched.length - 1].revision : this._sequence;
    const tooLargeResult = (bytes) => ({
      resetRequired: false, status: 200, tooLarge: true, notifyRevisionOnly: true,
      latestRevision, changeCount: matched.length, totalBytes: bytes, maxInlineBytes: this.maxInlineBytes, cursor,
    });
    if (hasOversized || totalBytes > this.maxInlineBytes) return tooLargeResult(totalBytes);
    const changes = matched.map((entry) => structuredClone(entry.change));
    const envelopeBytes = byteLengthOfJson(changes);
    if (envelopeBytes > this.maxInlineBytes) return tooLargeResult(envelopeBytes);
    return { resetRequired: false, status: 200, tooLarge: false, notifyRevisionOnly: false, upToDate: false, changes, totalBytes: envelopeBytes, cursor };
  }
}

function truncatePreview(value, maxLen = 120) {
  return value ? String(value).replace(/\s+/g, " ").trim().slice(0, maxLen) : "";
}

function buildLastMessagePreview(chat, entries) {
  if (chat?.lastMessagePreview && typeof chat.lastMessagePreview === "object") {
    return { ...chat.lastMessagePreview, text: truncatePreview(chat.lastMessagePreview.text, 120) };
  }
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const last = entries[entries.length - 1];
  if (!last || typeof last !== "object") return null;
  return {
    id: last.id ?? null, ts: last.ts ?? null,
    author: last.sender?.label || last.author || "",
    text: truncatePreview(last.text ?? last.content ?? "", 120),
  };
}

function stripMessageEntryBody(msg) {
  if (!msg || typeof msg !== "object") return msg;
  const copy = { ...msg };
  let strippedBytes = 0;
  for (const key of LONG_MESSAGE_BODY_KEYS) {
    if (!(key in copy)) continue;
    const val = copy[key];
    if (typeof val === "string") strippedBytes += Buffer.byteLength(val, "utf8");
    else if (val != null) { try { strippedBytes += byteLengthOfJson(val); } catch {} }
    delete copy[key];
  }
  copy.contentStripped = true;
  if (strippedBytes > 0) copy.strippedBytes = strippedBytes;
  return copy;
}

function projectUsageNumbers(usage) {
  if (!usage || typeof usage !== "object") return null;
  const out = {};
  for (const key of USAGE_NUMERIC_KEYS) if (usage[key] !== undefined) out[key] = usage[key];
  return Object.keys(out).length > 0 ? out : null;
}

export function projectChatListForScope(chats, { scope = "full", activeChatId = "" } = {}) {
  const list = Array.isArray(chats) ? chats : [];
  const normScope = SYNC_SCOPES.includes(scope) ? scope : "full";
  const targetId = String(activeChatId || "").trim();
  if (normScope === "full") return list.map((chat) => (chat && typeof chat === "object" ? { ...chat } : chat));

  return list.map((chat) => {
    if (!chat || typeof chat !== "object") return chat;
    const isActive = Boolean(targetId) && String(chat.id || "") === targetId;
    const hasTimeline = Array.isArray(chat.timeline);
    const hasMessages = Array.isArray(chat.messages);
    const timeline = hasTimeline ? chat.timeline : [];
    const messages = hasMessages ? chat.messages : [];
    const lastMessagePreview = buildLastMessagePreview(chat, hasTimeline ? timeline : messages);

    if (normScope === "list") {
      const members = Array.isArray(chat.members) ? chat.members : [];
      const busyCount = Number.isFinite(Number(chat.busyCount))
        ? Number(chat.busyCount)
        : members.filter((m) => Boolean(m?.runtime?.busy || m?.busy)).length;
      return {
        id: chat.id, title: chat.title ?? "", status: chat.status ?? "active",
        archived: chat.archived !== undefined ? Boolean(chat.archived) : chat.status === "archived",
        pinned: Boolean(chat.pinned), pinnedAt: Number(chat.pinnedAt || 0),
        workspaceId: chat.workspaceId ?? "", provider: chat.provider ?? "",
        revision: Number.isFinite(Number(chat.revision)) ? Number(chat.revision) : 0,
        createdAt: chat.createdAt ?? 0, updatedAt: chat.updatedAt ?? 0, lastOwnerMessageAt: chat.lastOwnerMessageAt ?? 0,
        busy: chat.busy !== undefined ? Boolean(chat.busy) : busyCount > 0, busyCount,
        memberCount: members.length || Number(chat.memberCount || 0),
        timelineCount: Number.isFinite(Number(chat.timelineCount)) ? Number(chat.timelineCount) : timeline.length,
        ...(hasMessages ? { messageCount: messages.length } : {}),
        pendingQuestionCount: Array.isArray(chat.pendingQuestions) ? chat.pendingQuestions.length : Number(chat.pendingQuestionCount || 0),
        pendingApprovalCount: Array.isArray(chat.pendingApprovals) ? chat.pendingApprovals.length : Number(chat.pendingApprovalCount || 0),
        usage: projectUsageNumbers(chat.usage), lastMessagePreview,
      };
    }

    const projected = { ...chat, lastMessagePreview, bodyStripped: !isActive };
    if (!isActive) {
      if (hasTimeline) {
        projected.timeline = timeline.map(stripMessageEntryBody);
        projected.timelineCount = Number.isFinite(Number(chat.timelineCount)) ? Number(chat.timelineCount) : timeline.length;
      }
      if (hasMessages) {
        projected.messages = messages.map(stripMessageEntryBody);
        projected.messageCount = Number.isFinite(Number(chat.messageCount)) ? Number(chat.messageCount) : messages.length;
      }
      if (Array.isArray(chat.members)) {
        projected.members = chat.members.map((member) => {
          if (!member || typeof member !== "object") return member;
          if (!member.runtime || typeof member.runtime !== "object") return { ...member };
          const { liveStreamingText: _s, liveThinkingText: _t, ...restRuntime } = member.runtime;
          return { ...member, runtime: restRuntime };
        });
      }
    }
    return projected;
  });
}

export class DeadlineScheduler {
  constructor({ setTimer = (fn, delayMs) => setTimeout(fn, delayMs), clearTimer = (handle) => clearTimeout(handle), nowFn = () => Date.now(), onError = null } = {}) {
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();
    this._onError = typeof onError === "function" ? onError : null;
    this._deadlines = new Map();
    this._timerHandle = null;
    this._armedDeadlineMs = null;
    this._seq = 0;
    this._disposed = false;
  }

  get size() { return this._deadlines.size; }
  has(name) { return this._deadlines.has(name); }
  getDeadline(name) { return this._deadlines.get(name)?.deadlineMs ?? null; }

  getNextDeadline() {
    let earliest = null;
    for (const [name, entry] of this._deadlines.entries()) {
      if (!earliest || entry.deadlineMs < earliest.deadlineMs || (entry.deadlineMs === earliest.deadlineMs && entry.seq < earliest.seq)) {
        earliest = { name, deadlineMs: entry.deadlineMs, seq: entry.seq };
      }
    }
    return earliest ? { name: earliest.name, deadlineMs: earliest.deadlineMs } : null;
  }

  list() {
    return Array.from(this._deadlines.entries())
      .map(([name, entry]) => ({ name, deadlineMs: entry.deadlineMs, seq: entry.seq }))
      .sort((a, b) => a.deadlineMs - b.deadlineMs || a.seq - b.seq)
      .map(({ name, deadlineMs }) => ({ name, deadlineMs }));
  }

  _clearArmedTimer() {
    if (this._timerHandle === null) return;
    const handle = this._timerHandle;
    this._timerHandle = null;
    this._armedDeadlineMs = null;
    this._clearTimer(handle);
  }

  _rearmTimer() {
    if (this._disposed) { this._clearArmedTimer(); return; }
    const next = this.getNextDeadline();
    if (!next) { this._clearArmedTimer(); return; }
    const now = this._now();
    const delayMs = Math.min(Math.max(0, next.deadlineMs - now), MAX_TIMER_DELAY_MS);
    const targetWakeMs = now + delayMs;
    if (this._timerHandle !== null && this._armedDeadlineMs === targetWakeMs) return;
    this._clearArmedTimer();
    this._armedDeadlineMs = targetWakeMs;
    this._timerHandle = this._setTimer(() => {
      this._timerHandle = null;
      this._armedDeadlineMs = null;
      this._onTick();
    }, delayMs);
  }

  _onTick() {
    if (this._disposed) return;
    const now = this._now();
    const due = Array.from(this._deadlines.entries())
      .filter(([, entry]) => entry.deadlineMs <= now)
      .map(([name, entry]) => ({ name, ...entry }))
      .sort((a, b) => a.deadlineMs - b.deadlineMs || a.seq - b.seq);
    for (const item of due) this._deadlines.delete(item.name);
    for (const item of due) {
      if (this._disposed) break;
      try { item.callback({ name: item.name, deadlineMs: item.deadlineMs, now }); }
      catch (err) { this._onError?.(err, { name: item.name, deadlineMs: item.deadlineMs }); }
    }
    this._rearmTimer();
  }

  schedule(name, deadlineMs, callback) {
    if (this._disposed) throw new Error("DeadlineScheduler is disposed");
    const key = typeof name === "string" ? name.trim() : "";
    if (!key) throw new Error("Deadline name must be a non-empty string");
    const ts = Number(deadlineMs);
    if (!Number.isFinite(ts)) throw new Error("deadlineMs must be a finite number");
    if (typeof callback !== "function") throw new Error("callback must be a function");
    this._seq += 1;
    this._deadlines.set(key, { deadlineMs: ts, callback, seq: this._seq });
    this._rearmTimer();
    return { name: key, deadlineMs: ts };
  }

  cancel(name) {
    const existed = this._deadlines.delete(typeof name === "string" ? name.trim() : "");
    if (existed) this._rearmTimer();
    return existed;
  }

  clear() {
    this._deadlines.clear();
    this._clearArmedTimer();
  }

  dispose() {
    this._disposed = true;
    this.clear();
  }
}
