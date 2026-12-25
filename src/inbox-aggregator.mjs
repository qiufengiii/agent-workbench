/**
 * Inbox Aggregator — high-SNR, action-blocking attention inbox across active
 * collaboration chats, pending permission approvals, actionable MR states,
 * stuck member errors, failed dispatch batches, and failing automations.
 *
 * Supports optional atomic JSON persistence for dismissed/snoozed items and
 * per-chat last-seen timestamps (chatSeenAt). Zero external dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./chat-store.mjs";

export const INBOX_ITEM_TYPES = Object.freeze([
  "pending_question",
  "pending_approval",
  "mr_attention",
  "member_error",
  "batch_done",
  "automation_failed",
]);

export const INBOX_PRIORITY_RANK = Object.freeze({
  critical: 3,
  high: 2,
  normal: 1,
});

export const INBOX_STATE_VERSION = 1;
export const DEFAULT_STALE_ERROR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GC_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const VALID_PRIORITIES = new Set(["critical", "high", "normal"]);
const TERMINAL_MR_STATUSES = new Set(["merged", "closed", "done", "cancelled", "canceled"]);
const MEMBER_ERROR_STATUSES = new Set(["error", "failed", "interrupted"]);
const FAILED_BATCH_STATUSES = new Set(["failed", "partial_failed"]);
const AUTOMATION_SUCCESS_STATUSES = new Set(["completed", "success", "done"]);
const AUTOMATION_FAILED_STATUSES = new Set(["failed", "error", "timeout"]);
const AUTOMATION_IN_PROGRESS_STATUSES = new Set(["running", "pending", "queued"]);

function safeCallList(fn) {
  if (typeof fn !== "function") return [];
  try {
    const res = fn();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function hasFiniteNumber(val) {
  return val !== undefined && val !== null && val !== "" && Number.isFinite(Number(val));
}

function cleanText(val, maxLen = 0) {
  if (val == null) return "";
  const s = String(val).replace(/\s+/g, " ").trim();
  if (!s) return "";
  return maxLen > 0 && s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function toTimestamp(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function normalizePriority(raw, fallback = "normal") {
  const key = String(raw || "").trim().toLowerCase();
  if (VALID_PRIORITIES.has(key)) return key;
  return VALID_PRIORITIES.has(fallback) ? fallback : "normal";
}

function isChatArchived(chat) {
  if (!chat || typeof chat !== "object") return true;
  return chat.status === "archived" || chat.archived === true;
}

function isAutomationChat(chat) {
  if (!chat || typeof chat !== "object") return false;
  if (chat.isAutomation === true || Boolean(chat.automationMeta?.taskId)) return true;
  const rawTitle = String(chat.title || chat.name || "");
  return rawTitle.includes("[定时任务]");
}

function getChatTitle(chat) {
  return cleanText(chat?.title || chat?.name || chat?.id || "未命名对话", 120);
}

function isMemberBusy(member, runtime = null) {
  if (!member || typeof member !== "object") return false;
  const rt = runtime || member.runtime;
  if (rt?.busy === true || member.busy === true) return true;
  const status = String(member.status || "").trim().toLowerCase();
  return status === "busy" || status === "running" || status === "working";
}
function isModeratorBusy(chat, getMemberRuntime = null) {
  const members = Array.isArray(chat?.members) ? chat.members : [];
  for (const m of members) {
    if (!m || typeof m !== "object") continue;
    if (String(m.role || "").trim().toLowerCase() !== "moderator") continue;
    const rt = m.runtime || (getMemberRuntime ? getMemberRuntime(String(chat.id || ""), String(m.id || ""), m) : null) || chat.runtimeByMember?.[m.id] || null;
    if (isMemberBusy(m, rt)) return true;
  }
  return false;
}

function isOwnerTimelineEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const senderRole = String(entry.sender?.role || entry.senderRole || entry.role || "")
    .trim()
    .toLowerCase();
  const senderId = String(entry.sender?.memberId || entry.senderId || "")
    .trim()
    .toLowerCase();
  return senderRole === "owner" || senderRole === "user" || senderId === "owner";
}

function getLastOwnerMessageAt(chat) {
  if (!chat || typeof chat !== "object") return 0;
  let latest = toTimestamp(chat.lastOwnerMessageAt);
  const preview = chat.lastMessagePreview;
  if (preview && typeof preview === "object") {
    const pRole = String(preview.sender?.role || preview.senderRole || preview.role || "")
      .trim()
      .toLowerCase();
    if (pRole === "owner" || pRole === "user") {
      latest = Math.max(latest, toTimestamp(preview.ts || preview.createdAt));
    }
  }
  const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
  for (let i = timeline.length - 1; i >= 0; i--) {
    const entry = timeline[i];
    if (!isOwnerTimelineEntry(entry)) continue;
    const ts = toTimestamp(entry.ts || entry.createdAt);
    if (ts > latest) latest = ts;
    if (ts > 0) break;
  }
  return latest;
}

function buildQuestionsPreview(promptObj) {
  const rawQuestions = Array.isArray(promptObj?.questions) ? promptObj.questions : [];
  const list =
    rawQuestions.length > 0
      ? rawQuestions
      : promptObj?.question
        ? [{ header: promptObj.header, question: promptObj.question, options: promptObj.options }]
        : [];

  const previews = [];
  for (const q of list.slice(0, 2)) {
    if (!q || typeof q !== "object") continue;
    const header = cleanText(q.header || "", 40);
    const question = cleanText(q.question || q.prompt || q.text || "", 120);
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = [];
    for (const opt of rawOpts) {
      if (options.length >= 4) break;
      const label =
        typeof opt === "string" || typeof opt === "number"
          ? cleanText(opt, 60)
          : cleanText(opt?.label ?? opt?.text ?? opt?.title ?? opt?.name ?? opt?.value ?? "", 60);
      if (label) options.push(label);
    }
    if (!header && !question && options.length === 0) continue;
    previews.push({ header, question, options });
  }
  return previews;
}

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

function isStrongActionItem(item) {
  if (!item || typeof item !== "object") return false;
  return (
    item.type === "pending_question" ||
    item.type === "pending_approval" ||
    item.priority === "critical" ||
    item.priority === "high"
  );
}

function summarizeCheckpoints(cp) {
  if (!cp || typeof cp !== "object") return null;
  const approvedUsers = Array.isArray(cp.approvedUsers) ? cp.approvedUsers.filter(Boolean) : [];
  const failedList = Array.isArray(cp.failed)
    ? cp.failed
    : Array.isArray(cp.failedCheckpoints)
      ? cp.failedCheckpoints
      : [];
  const failedCount = hasFiniteNumber(cp.failedCount) ? Number(cp.failedCount) : failedList.length;
  const unresolvedCount = hasFiniteNumber(cp.unresolvedCount)
    ? Number(cp.unresolvedCount)
    : hasFiniteNumber(cp.unresolvedComments)
      ? Number(cp.unresolvedComments)
      : 0;
  return {
    allPass: cp.allPass === true,
    approvedUsers,
    failedList,
    failedCount,
    unresolvedCount,
  };
}

function evaluateMrMemberAttention(member) {
  if (!member || typeof member !== "object") return null;
  const status = String(member.status || "").trim().toLowerCase();
  if (TERMINAL_MR_STATUSES.has(status)) return null;

  const isPeer = member.mrReviewMode === "peer_review" || (!member.mr && Boolean(member.peerMr));
  const mr = isPeer ? member.peerMr || {} : member.mr || {};
  const mrStatus = String(mr.status || "").trim().toLowerCase();
  if (mrStatus && TERMINAL_MR_STATUSES.has(mrStatus)) return null;

  const repoName = cleanText(mr.repoName || "", 60);
  const mrId = cleanText(mr.mrId || "", 32);
  const mrTag = [repoName, mrId ? `!${mrId}` : ""].filter(Boolean).join(" ").trim();
  const mrTitle = cleanText(mr.title || "", 120);
  const mrUrl = String(mr.mrUrl || mr.url || "").trim();
  const lastError = cleanText(mr.lastError || member.lastError || "", 240);
  const cp = summarizeCheckpoints(mr.checkpointsSummary || mr.checkpoints);

  let reason = "";
  const priority = "high";
  let actionLabel = "查看 MR";

  const needsManualMerge =
    cp?.allPass === true &&
    (mr.autoMerge === false || status === "ready_to_merge" || status === "approved");
  const needsPeerOrExplicitApproval =
    (isPeer && (status === "waiting_approval" || status === "needs_review")) ||
    mr.needsApproval === true;

  if (status === "failed" || status === "error" || Boolean(lastError)) {
    reason = lastError ? `MR 异常：${lastError}` : "MR 评审/合并流程异常，需人工介入";
    actionLabel = "处理异常";
  } else if (
    mr.deepAuditMode === true ||
    status === "blocked" ||
    status === "needs_attention" ||
    status === "paused"
  ) {
    if (mr.deepAuditMode === true) {
      reason = "MR 多轮评审触发熔断，需要全局复盘与人工决策";
      actionLabel = "介入处理";
    } else if (status === "paused") {
      reason = "MR 自动跟进已暂停，等待恢复或人工处理";
      actionLabel = "查看进度";
    } else {
      reason = "MR 评审存在阻塞项，需要介入处理";
      actionLabel = "介入处理";
    }
  } else if (needsManualMerge) {
    reason = `卡点已全部通过${cp.approvedUsers.length ? `（已核准：${cp.approvedUsers.join("、")}）` : ""}，待确认合入`;
    actionLabel = "确认合入";
  } else if (needsPeerOrExplicitApproval) {
    reason = isPeer ? "他人 MR 评审已完成/待你核准" : "MR 等待核准确认";
    actionLabel = "去核准";
  } else {
    return null;
  }

  return {
    mrTag, mrId, repoName, mrTitle, mrUrl, reason, priority, actionLabel, isPeer, status,
    allPass: Boolean(cp?.allPass),
    autoMerge: mr.autoMerge !== undefined ? Boolean(mr.autoMerge) : undefined,
    round: Number(mr.round || 0),
  };
}
function classifyAutomationRunStatus(run) {
  if (!run || typeof run !== "object") return "other";
  const status = String(run.status || "").trim().toLowerCase();
  if (AUTOMATION_IN_PROGRESS_STATUSES.has(status)) return "in_progress";
  if (AUTOMATION_FAILED_STATUSES.has(status) || run.ok === false) return "failed";
  if (AUTOMATION_SUCCESS_STATUSES.has(status) || run.ok === true) return "success";
  return "other";
}
function getAutomationRunTs(run) { return toTimestamp(run?.finishedAt || run?.completedAt || run?.updatedAt || run?.startedAt || run?.ts); }

export class InboxAggregator {
  constructor(options = {}) {
    this._getChats = typeof options.getChats === "function" ? options.getChats : () => [];
    this._getPendingApprovals = typeof options.getPendingApprovals === "function" ? options.getPendingApprovals : () => [];
    this._getRecentAutomationRuns = typeof options.getRecentAutomationRuns === "function" ? options.getRecentAutomationRuns : () => [];
    this._getMemberRuntime = typeof options.getMemberRuntime === "function" ? options.getMemberRuntime : null;
    this._getRevision = typeof options.getRevision === "function" ? options.getRevision : null;
    this._cacheTtlMs = hasFiniteNumber(options.cacheTtlMs) && Number(options.cacheTtlMs) >= 0 ? Number(options.cacheTtlMs) : 500;
    this._now = typeof options.now === "function" ? options.now : () => Date.now();
    this._logger = options.logger || null;
    this._storagePath = typeof options.storagePath === "string" && options.storagePath.trim() ? path.resolve(options.storagePath.trim()) : "";
    this._staleErrorTtlMs = hasFiniteNumber(options.staleErrorTtlMs) && Number(options.staleErrorTtlMs) >= 0 ? Number(options.staleErrorTtlMs) : DEFAULT_STALE_ERROR_TTL_MS;
    this._dismissedMeta = new Map();
    this._chatSeenAt = new Map();
    this._externalDismissedSet = options.dismissedSet instanceof Set ? options.dismissedSet : null;
    this._internalRev = 0;
    this._dirty = true;
    this._snapshotCache = new Map();
    this._cacheStats = { hits: 0, misses: 0, builds: 0 };

    this._loadFromDisk();
    if (options.dismissedSet instanceof Set || Array.isArray(options.dismissedSet)) {
      const now = this._now();
      for (const raw of options.dismissedSet) {
        const key = String(raw || "").trim();
        if (key && !this._dismissedMeta.has(key)) this._dismissedMeta.set(key, { ts: now, snoozeUntil: 0 });
      }
      if (this._externalDismissedSet) {
        for (const key of this._dismissedMeta.keys()) this._externalDismissedSet.add(key);
      }
    }
  }
  _loadFromDisk() {
    if (!this._storagePath || !fs.existsSync(this._storagePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this._storagePath, "utf8"));
      if (!isPlainObject(parsed)) return;
      const now = this._now();
      if (isPlainObject(parsed.dismissed)) {
        for (const [rawId, entry] of Object.entries(parsed.dismissed)) {
          const key = String(rawId || "").trim();
          if (!key || !entry) continue;
          const ts = (isPlainObject(entry) ? toTimestamp(entry.ts) : toTimestamp(entry)) || now;
          const snoozeUntil = isPlainObject(entry) ? toTimestamp(entry.snoozeUntil) : 0;
          if (snoozeUntil > 0 && now >= snoozeUntil) continue;
          this._dismissedMeta.set(key, { ts, snoozeUntil });
        }
      }
      if (isPlainObject(parsed.chatSeenAt)) {
        for (const [rawChatId, rawTs] of Object.entries(parsed.chatSeenAt)) {
          const cid = String(rawChatId || "").trim(), ts = toTimestamp(rawTs);
          if (cid && ts > 0 && now - ts <= GC_RETENTION_MS) this._chatSeenAt.set(cid, ts);
        }
      }
    } catch (err) {
      this._logger?.warn?.(`[inbox-aggregator] failed to load state from ${this._storagePath}: ${err.message}`);
    }
  }

  _gc(now = this._now()) {
    for (const [key, entry] of this._dismissedMeta.entries()) {
      if (entry && entry.snoozeUntil > 0 && now >= entry.snoozeUntil) {
        this._dismissedMeta.delete(key);
        this._externalDismissedSet?.delete(key);
      }
    }
    for (const [cid, ts] of this._chatSeenAt.entries()) {
      if (!Number.isFinite(ts) || ts <= 0 || now - ts > GC_RETENTION_MS) {
        this._chatSeenAt.delete(cid);
      }
    }
  }

  _persist(now = this._now()) {
    this._gc(now);
    if (!this._storagePath) return;
    const dismissed = {};
    for (const [key, entry] of this._dismissedMeta.entries()) {
      dismissed[key] = {
        ts: Number(entry?.ts || now),
        snoozeUntil: Number(entry?.snoozeUntil || 0),
      };
    }
    const chatSeenAt = {};
    for (const [cid, ts] of this._chatSeenAt.entries()) {
      chatSeenAt[cid] = Number(ts);
    }
    try {
      writeJsonAtomic(this._storagePath, {
        version: INBOX_STATE_VERSION,
        dismissed,
        chatSeenAt,
      });
    } catch (err) {
      this._logger?.warn?.(`[inbox-aggregator] failed to persist state to ${this._storagePath}: ${err.message}`);
    }
  }

  markDirty() {
    this._internalRev += 1;
    this._dirty = true;
    this._snapshotCache.clear();
  }
  getCacheStats() {
    return { ...this._cacheStats, dirty: this._dirty, revision: this._internalRev, cacheTtlMs: this._cacheTtlMs };
  }
  _readRevision() {
    if (!this._getRevision) return null;
    try { return this._getRevision(); } catch { return Symbol("rev_err"); }
  }
  _nextSnoozeExpiry(now) {
    let minExpiry = Infinity;
    for (const entry of this._dismissedMeta.values()) {
      if (entry?.snoozeUntil > now && entry.snoozeUntil < minExpiry) minExpiry = entry.snoozeUntil;
    }
    return minExpiry;
  }
  dismiss(itemId, { snoozeMs = 0 } = {}) {
    const key = String(itemId || "").trim();
    if (!key) return false;
    const now = this._now();
    const snooze = hasFiniteNumber(snoozeMs) && Number(snoozeMs) > 0 ? Math.floor(Number(snoozeMs)) : 0;
    this._dismissedMeta.set(key, { ts: now, snoozeUntil: snooze > 0 ? now + snooze : 0 });
    this._externalDismissedSet?.add(key);
    this.markDirty();
    this._persist(now);
    return true;
  }

  dismissMany(itemIds = [], { snoozeMs = 0 } = {}) {
    const list = Array.isArray(itemIds) ? itemIds : itemIds instanceof Set ? Array.from(itemIds) : [];
    const now = this._now();
    const snooze = hasFiniteNumber(snoozeMs) && Number(snoozeMs) > 0 ? Math.floor(Number(snoozeMs)) : 0;
    const snoozeUntil = snooze > 0 ? now + snooze : 0;

    const seen = new Set();
    const dismissedIds = [];
    for (const raw of list) {
      const key = String(raw || "").trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      this._dismissedMeta.set(key, { ts: now, snoozeUntil });
      this._externalDismissedSet?.add(key);
      dismissedIds.push(key);
    }
    if (dismissedIds.length > 0) {
      this.markDirty();
      this._persist(now);
    }
    return { dismissedIds, dismissedCount: dismissedIds.length };
  }
  undismiss(itemId) {
    const key = String(itemId || "").trim();
    if (!key) return false;
    const changed = this._dismissedMeta.delete(key) || (this._externalDismissedSet ? this._externalDismissedSet.delete(key) : false);
    if (changed) {
      this.markDirty();
      this._persist();
    }
    return changed;
  }

  isDismissed(itemId, now = this._now()) {
    const key = String(itemId || "").trim();
    if (!key) return false;
    const entry = this._dismissedMeta.get(key);
    if (entry) {
      if (entry.snoozeUntil > 0 && now >= entry.snoozeUntil) {
        this._dismissedMeta.delete(key);
        this._externalDismissedSet?.delete(key);
        return false;
      }
      return true;
    }
    if (this._externalDismissedSet && this._externalDismissedSet.has(key)) {
      return true;
    }
    return false;
  }

  markChatSeen(chatId, ts = undefined) {
    const cid = String(chatId || "").trim();
    if (!cid) return 0;
    const now = this._now();
    const resolvedTs = ts === undefined || ts === null ? now : toTimestamp(ts) || now;
    this._chatSeenAt.set(cid, Math.max(this._chatSeenAt.get(cid) || 0, resolvedTs));
    this.markDirty();
    this._persist(now);
    return this._chatSeenAt.get(cid);
  }
  getChatSeenAt(chatId) {
    const cid = String(chatId || "").trim();
    return cid ? this._chatSeenAt.get(cid) || 0 : 0;
  }
  clearDismissed() {
    const now = this._now();
    const hadEntries = this._dismissedMeta.size > 0 || (this._externalDismissedSet?.size || 0) > 0;
    const prevSize = this.getDismissedIds(now).length;
    this._dismissedMeta.clear();
    this._externalDismissedSet?.clear();
    if (hadEntries) {
      this.markDirty();
      this._persist(now);
    }
    return prevSize;
  }

  getDismissedIds(now = this._now()) {
    const out = new Set();
    for (const [key, entry] of this._dismissedMeta.entries()) {
      if (entry && entry.snoozeUntil > 0 && now >= entry.snoozeUntil) {
        this._dismissedMeta.delete(key);
        this._externalDismissedSet?.delete(key);
        continue;
      }
      out.add(key);
    }
    if (this._externalDismissedSet) {
      for (const raw of this._externalDismissedSet) {
        const key = String(raw || "").trim();
        if (key) out.add(key);
      }
    }
    return Array.from(out);
  }

  buildSnapshot({ includeDismissed = false } = {}) {
    const now = this._now();
    const cacheKey = includeDismissed ? "all" : "active";
    const extRev = this._readRevision();
    const extDismissedSize = this._externalDismissedSet ? this._externalDismissedSet.size : -1;
    const cached = this._snapshotCache.get(cacheKey);
    const revMatches = extRev === null ? true : typeof extRev !== "symbol" && Object.is(extRev, cached?.extRev);
    const ttlValid = cached && now >= cached.builtAt && (this._cacheTtlMs > 0 ? now - cached.builtAt < this._cacheTtlMs : extRev !== null && typeof extRev !== "symbol");
    if (cached && !this._dirty && cached.internalRev === this._internalRev && revMatches && ttlValid && cached.extDismissedSize === extDismissedSize && now < cached.nextSnoozeExpiry) {
      this._cacheStats.hits += 1;
      return cached.snapshot;
    }
    this._cacheStats.misses += 1;
    this._cacheStats.builds += 1;
    const chats = safeCallList(this._getChats);
    const externalApprovals = safeCallList(this._getPendingApprovals);
    const automationRuns = safeCallList(this._getRecentAutomationRuns);

    const rawItems = [];
    const seenIds = new Set();
    const chatTitleById = new Map();
    let dismissedCount = 0;

    const pushItem = (item) => {
      if (!item || !item.id || seenIds.has(item.id)) return;
      seenIds.add(item.id);
      if (this.isDismissed(item.id, now)) {
        dismissedCount += 1;
        if (!includeDismissed) return;
      }
      rawItems.push(item);
    };

    const collectedApprovals = [];
    const seenApprovalKeys = new Set();

    // Index active chats first
    const activeChats = [];
    for (const chat of chats) {
      if (!chat || typeof chat !== "object" || !chat.id) continue;
      chatTitleById.set(String(chat.id), getChatTitle(chat));
      if (isChatArchived(chat)) continue;
      activeChats.push(chat);
    }

    // 1. Collect per-chat items: pending_question, mr_attention, member_error, batch_done, embedded approvals
    for (const chat of activeChats) {
      const chatId = String(chat.id);
      const chatTitle = getChatTitle(chat);
      const lastTl = Array.isArray(chat.timeline) && chat.timeline.length > 0 ? chat.timeline[chat.timeline.length - 1] : null;
      const chatUpdatedAt = toTimestamp(chat.updatedAt || chat.lastMessagePreview?.ts || lastTl?.ts || lastTl?.createdAt || chat.createdAt);
      const chatSeenAt = this.getChatSeenAt(chatId);
      const lastOwnerMessageAt = getLastOwnerMessageAt(chat);
      const recoveryStatus = String(chat.recovery?.status || "").trim().toLowerCase();
      const isResuming = recoveryStatus === "resuming";
      const moderatorBusy = isModeratorBusy(chat, this._getMemberRuntime);
      const automationChat = isAutomationChat(chat);

      // 1a. pending_question (AskUserQuestion — never auto-decays via chatSeenAt or TTL)
      const pendingQuestions = Array.isArray(chat.pendingQuestions) ? chat.pendingQuestions : [];
      for (let qi = 0; qi < pendingQuestions.length; qi++) {
        const q = pendingQuestions[qi];
        if (!q || typeof q !== "object") continue;
        const qStatus = String(q.status || "pending").trim().toLowerCase();
        if (qStatus !== "pending") continue;
        const qId = cleanText(q.id || `idx_${qi}`, 120);
        const questions = Array.isArray(q.questions) ? q.questions : [];
        const firstQ = questions[0] || null;
        const title =
          cleanText(q.title, 120) ||
          cleanText(firstQ?.question || q.question, 120) ||
          "待回答确认问题";
        const askerLabel = cleanText(q.asker?.label || q.memberLabel || "", 40);
        const contextText = cleanText(q.context || firstQ?.question || "", 200);
        const subtitleParts = [];
        if (askerLabel) subtitleParts.push(`来自 @${askerLabel}`);
        if (questions.length > 1) subtitleParts.push(`共 ${questions.length} 个问题`);
        if (contextText && contextText !== title) subtitleParts.push(contextText);
        const ts = toTimestamp(q.createdAt || q.ts) || chatUpdatedAt;
        const questionsPreview = buildQuestionsPreview(q);

        pushItem({
          id: `question:${chatId}:${qId}`,
          type: "pending_question",
          priority: normalizePriority(q.priority, "critical"),
          chatId,
          chatTitle,
          title,
          subtitle: subtitleParts.join(" · ") || "等待你的决策与回复",
          ts,
          createdAt: ts,
          actionLabel: "去回答",
          meta: {
            questionId: qId,
            questionCount: questions.length || 1,
            memberId: String(q.asker?.memberId || q.memberId || ""),
            memberLabel: askerLabel,
            questionsPreview,
          },
        });
      }

      // 1b. Collect any embedded chat.pendingApprovals (deduped with global getPendingApprovals below)
      if (Array.isArray(chat.pendingApprovals)) {
        for (const ap of chat.pendingApprovals) {
          if (!ap || typeof ap !== "object") continue;
          const apId = cleanText(ap.id || ap.requestId || "", 120);
          const dedupKey = apId || `${chatId}:${ap.tool || ap.toolName || ap.action || ""}:${ap.createdAt || 0}`;
          if (seenApprovalKeys.has(dedupKey)) continue;
          seenApprovalKeys.add(dedupKey);
          collectedApprovals.push({ ...ap, chatId: ap.chatId || chatId, chatTitle: ap.chatTitle || chatTitle });
        }
      }

      // 1c. mr_attention (only truly actionable human-intervention states)
      const members = Array.isArray(chat.members) ? chat.members : [];
      const mrCapturedMemberIds = new Set();

      for (const m of members) {
        if (!m || typeof m !== "object") continue;
        const memberId = String(m.id || m.label || "");
        const memberLabel = cleanText(m.label || m.roleTag || m.role || "成员", 60);

        if (m.role === "mr_review" || m.mr || m.peerMr) {
          const mrInfo = evaluateMrMemberAttention(m);
          if (mrInfo) {
            mrCapturedMemberIds.add(memberId);
            const mrKey = mrInfo.mrId || memberId || "mr";
            const headline = mrInfo.mrTag
              ? `MR ${mrInfo.mrTag}${mrInfo.mrTitle ? ` · ${mrInfo.mrTitle}` : ""}`
              : mrInfo.mrTitle || `${memberLabel} 待处理`;
            const ts =
              toTimestamp(
                m.mr?.updatedAt ||
                  m.mr?.allPassNotifiedAt ||
                  m.peerMr?.updatedAt ||
                  m.updatedAt ||
                  m.createdAt,
              ) || chatUpdatedAt;

            pushItem({
              id: `mr:${chatId}:${memberId}:${mrKey}`,
              type: "mr_attention",
              priority: normalizePriority(mrInfo.priority, "high"),
              chatId,
              chatTitle,
              title: cleanText(headline, 140),
              subtitle: mrInfo.reason,
              ts,
              createdAt: ts,
              actionLabel: mrInfo.actionLabel,
              meta: {
                memberId,
                memberLabel,
                mrId: mrInfo.mrId,
                repoName: mrInfo.repoName,
                mrUrl: mrInfo.mrUrl,
                status: mrInfo.status,
                allPass: mrInfo.allPass,
                autoMerge: mrInfo.autoMerge,
                round: mrInfo.round,
                isPeer: mrInfo.isPeer,
              },
            });
          }
        }
      }

      // 1d. member_error (stuck error/failed/interrupted, not resuming, not seen, not superseded, within TTL)
      if (!isResuming) {
        for (const m of members) {
          if (!m || typeof m !== "object") continue;
          const memberId = String(m.id || m.label || "");
          if (mrCapturedMemberIds.has(memberId)) continue;
          const status = String(m.status || "").trim().toLowerCase();
          if (!MEMBER_ERROR_STATUSES.has(status)) continue;

          const memberRt = m.runtime || (this._getMemberRuntime ? this._getMemberRuntime(chatId, memberId, m) : null) || chat.runtimeByMember?.[memberId] || null;
          const errorTs = toTimestamp(m.lastErrorAt || m.updatedAt || memberRt?.startedAt || m.createdAt) || chatUpdatedAt;
          if (chatSeenAt > 0 && errorTs <= chatSeenAt) continue;
          if (lastOwnerMessageAt > 0 && errorTs > 0 && lastOwnerMessageAt > errorTs) continue;
          if (this._staleErrorTtlMs > 0 && errorTs > 0 && now - errorTs > this._staleErrorTtlMs) continue;
          const memberLabel = cleanText(m.label || m.roleTag || m.role || "角色", 60);
          const errDetail = cleanText(m.lastError || m.error || memberRt?.lastError || memberRt?.lastActivity || "", 220);
          const isInterrupted = status === "interrupted";
          const title = isInterrupted ? `@${memberLabel} 执行中断` : `@${memberLabel} 执行报错`;
          const subtitle =
            errDetail || (isInterrupted ? "角色任务在断点处中断，等待恢复或重派" : "角色运行异常，需排查并重试");

          pushItem({
            id: `member_error:${chatId}:${memberId}`,
            type: "member_error",
            priority: "high",
            chatId,
            chatTitle,
            title,
            subtitle,
            ts: errorTs,
            createdAt: errorTs,
            actionLabel: "去排查",
            meta: {
              memberId,
              memberLabel,
              role: String(m.role || ""),
              status,
              error: errDetail,
            },
          });
        }
      }

      // 1e. batch_done (ONLY failed/partial_failed batches with failed>0 or aborted>0,
      //     moderator not busy, no newer owner message, not seen, within TTL, non-automation chat)
      if (!automationChat && !moderatorBusy) {
        const batchesToInspect = [];
        const seenBatchIds = new Set();
        const addBatchCandidate = (batch) => {
          if (!batch || typeof batch !== "object") return;
          const bid = cleanText(batch.id || batch.batchId || "", 120);
          if (!bid || seenBatchIds.has(bid)) return;
          seenBatchIds.add(bid);
          batchesToInspect.push(batch);
        };

        if (chat.activeDispatch) addBatchCandidate(chat.activeDispatch);
        if (Array.isArray(chat.recentBatches)) chat.recentBatches.forEach(addBatchCandidate);
        if (Array.isArray(chat.batches)) chat.batches.forEach(addBatchCandidate);
        if (Array.isArray(chat.dispatchBatches)) chat.dispatchBatches.forEach(addBatchCandidate);

        const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
        for (let i = timeline.length - 1; i >= 0 && i >= timeline.length - 30; i--) {
          const entry = timeline[i];
          if (entry?.meta?.eventType === "dispatch_batch_done" && entry.meta.batchId) {
            const failedCount = Number(entry.meta.failed || 0);
            const abortedCount = Number(entry.meta.aborted || 0);
            if (failedCount <= 0 && abortedCount <= 0) continue;
            addBatchCandidate({
              id: entry.meta.batchId,
              title: entry.meta.title || "并行分工批次",
              status: "partial_failed",
              completedAt: entry.ts || chatUpdatedAt,
              total: Number(entry.meta.total || 0),
              completed: Number(entry.meta.completed || 0),
              failed: failedCount,
              aborted: abortedCount,
              tasks: Array.isArray(entry.meta.workers) ? entry.meta.workers : [],
            });
          }
        }

        for (const batch of batchesToInspect) {
          const bStatus = String(batch.status || "").trim().toLowerCase();
          if (!FAILED_BATCH_STATUSES.has(bStatus)) continue;

          const batchId = cleanText(batch.id || batch.batchId, 120);
          const tasks = Array.isArray(batch.tasks) ? batch.tasks : [];
          const total = hasFiniteNumber(batch.total) && Number(batch.total) > 0 ? Number(batch.total) : tasks.length;
          const completed = hasFiniteNumber(batch.completed)
            ? Number(batch.completed)
            : tasks.filter((t) => t?.status === "done" || t?.status === "completed").length;
          const failed = hasFiniteNumber(batch.failed)
            ? Number(batch.failed)
            : tasks.filter((t) => t?.status === "error" || t?.status === "failed").length;
          const aborted = hasFiniteNumber(batch.aborted)
            ? Number(batch.aborted)
            : tasks.filter((t) => t?.status === "aborted").length;

          if (failed <= 0 && aborted <= 0) continue;

          const batchTs =
            toTimestamp(batch.completedAt || batch.finishedAt || batch.updatedAt || batch.ts) || chatUpdatedAt;
          if (chatSeenAt > 0 && batchTs <= chatSeenAt) continue;
          if (lastOwnerMessageAt > 0 && batchTs > 0 && lastOwnerMessageAt > batchTs) continue;
          if (this._staleErrorTtlMs > 0 && batchTs > 0 && now - batchTs > this._staleErrorTtlMs) continue;

          const batchTitle = cleanText(batch.title || batch.planTitle || "并行分工批次", 100);
          const summaryParts = [];
          if (total > 0) summaryParts.push(`${completed}/${total} 完成`);
          if (failed > 0) summaryParts.push(`${failed} 失败`);
          if (aborted > 0) summaryParts.push(`${aborted} 中止`);

          pushItem({
            id: `batch:${chatId}:${batchId}`,
            type: "batch_done",
            priority: "high",
            chatId,
            chatTitle,
            title: `批次「${batchTitle}」已结束（含异常）`,
            subtitle: summaryParts.join(" · ") || "并行任务包含异常项，等待排查处理",
            ts: batchTs,
            createdAt: batchTs,
            actionLabel: "去排查",
            meta: {
              batchId,
              status: bStatus,
              total,
              completed,
              failed,
              aborted,
              partialFailed: true,
            },
          });
        }
      }
    }

    // 2. pending_approval (never auto-decays via chatSeenAt or TTL)
    for (const ap of externalApprovals) {
      if (!ap || typeof ap !== "object") continue;
      const apId = cleanText(ap.id || ap.requestId || "", 120);
      const dedupKey = apId || `${ap.chatId || ""}:${ap.tool || ap.toolName || ap.action || ""}:${ap.createdAt || 0}`;
      if (seenApprovalKeys.has(dedupKey)) continue;
      seenApprovalKeys.add(dedupKey);
      collectedApprovals.push(ap);
    }

    for (let i = 0; i < collectedApprovals.length; i++) {
      const ap = collectedApprovals[i];
      const apStatus = String(ap.status || "pending").trim().toLowerCase();
      if (apStatus && apStatus !== "pending" && apStatus !== "waiting") continue;

      const apId = cleanText(ap.id || ap.requestId || `ap_${i}`, 120);
      const chatId = String(ap.chatId || "").trim();
      const chatTitle =
        cleanText(ap.chatTitle, 120) || (chatId ? chatTitleById.get(chatId) : "") || "权限审批";
      const toolName = cleanText(ap.tool || ap.toolName || ap.action || ap.category || "敏感操作", 60);
      const commandText = cleanText(ap.command || ap.target || ap.targetPath || ap.summary || ap.description || "", 200);
      const reasonText = cleanText(ap.reason || "", 200);
      const risk = String(ap.risk || ap.riskLevel || "").trim().toLowerCase();
      const memberLabel = cleanText(ap.memberLabel || "", 40);
      const title = cleanText(ap.title, 120) || `待审批：${toolName}`;
      const subtitleParts = [];
      if (memberLabel) subtitleParts.push(`@${memberLabel}`);
      if (risk) subtitleParts.push(`风险 ${risk}`);
      if (commandText) subtitleParts.push(commandText);
      else if (reasonText) subtitleParts.push(reasonText);
      const ts = toTimestamp(ap.createdAt || ap.requestedAt || ap.ts) || now;

      pushItem({
        id: `approval:${apId}`,
        type: "pending_approval",
        priority: normalizePriority(ap.priority, "critical"),
        chatId,
        chatTitle,
        title,
        subtitle: subtitleParts.join(" · ") || "等待你批准或拒绝该权限请求",
        ts,
        createdAt: ts,
        actionLabel: "去审批",
        meta: {
          approvalId: apId,
          chatId,
          tool: toolName,
          risk,
          command: commandText,
          reason: reasonText,
          memberId: String(ap.memberId || ""),
          memberLabel,
        },
      });
    }

    // 3. automation_failed (grouped by taskId/automationId, auto-clears if latest finished run succeeded,
    //    folds consecutive failures into 1 item with meta.consecutiveFailures)
    const automationGroups = new Map();
    for (let i = 0; i < automationRuns.length; i++) {
      const run = automationRuns[i];
      if (!run || typeof run !== "object") continue;
      const automationId = cleanText(run.taskId || run.automationId || run.jobId || "", 100);
      const groupKey = automationId || (run.id || run.runId ? `run:${cleanText(run.id || run.runId, 120)}` : `idx:${i}`);
      let bucket = automationGroups.get(groupKey);
      if (!bucket) {
        bucket = [];
        automationGroups.set(groupKey, bucket);
      }
      bucket.push({ run, idx: i, ts: getAutomationRunTs(run) });
    }

    for (const entries of automationGroups.values()) {
      // Sort newest first; preserve earlier index on equal timestamp (automation-store unshifts newest first)
      entries.sort((a, b) => {
        if (b.ts !== a.ts) return b.ts - a.ts;
        return a.idx - b.idx;
      });

      // Skip in-progress runs to inspect the latest finished run
      let latestFinishedIdx = -1;
      for (let i = 0; i < entries.length; i++) {
        const cls = classifyAutomationRunStatus(entries[i].run);
        if (cls === "in_progress") continue;
        latestFinishedIdx = i;
        break;
      }
      if (latestFinishedIdx < 0) continue;

      const latestEntry = entries[latestFinishedIdx];
      const latestCls = classifyAutomationRunStatus(latestEntry.run);
      // If the latest finished run succeeded (or isn't failed), older failures auto-clear
      if (latestCls !== "failed") continue;

      let consecutiveFailures = 0;
      for (let i = latestFinishedIdx; i < entries.length; i++) {
        const cls = classifyAutomationRunStatus(entries[i].run);
        if (cls === "in_progress") continue;
        if (cls === "failed") {
          consecutiveFailures += 1;
        } else {
          break;
        }
      }

      const run = latestEntry.run;
      const runStatus = String(run.status || "").trim().toLowerCase();
      const automationId = cleanText(run.taskId || run.automationId || run.jobId || "", 100);
      const runId = cleanText(
        run.id || run.runId || `${automationId || "auto"}_${run.finishedAt || run.startedAt || latestEntry.idx}`,
        120,
      );
      const automationName = cleanText(
        run.taskName || run.automationName || run.jobName || run.name || run.title || automationId || "定时任务",
        100,
      );
      const chatId = String(run.chatId || "").trim();
      const chatTitle =
        cleanText(run.chatTitle, 120) ||
        (chatId ? chatTitleById.get(chatId) : "") ||
        automationName;
      const errMsg = cleanText(run.error || run.errorMessage || run.summary || "定时任务执行失败", 220);
      const subtitle =
        consecutiveFailures > 1 ? `连续失败 ${consecutiveFailures} 次 · ${errMsg}` : errMsg;
      const ts = latestEntry.ts;

      pushItem({
        id: `automation:${runId}`,
        type: "automation_failed",
        priority: normalizePriority(run.priority, "high"),
        chatId,
        chatTitle,
        title: `定时任务「${automationName}」执行失败`,
        subtitle,
        ts,
        createdAt: ts,
        actionLabel: chatId ? "查看对话" : "查看日志",
        meta: {
          runId,
          automationId,
          automationName,
          taskId: automationId,
          taskName: automationName,
          status: runStatus || "failed",
          error: errMsg,
          consecutiveFailures,
        },
      });
    }

    // Sort strictly by priority (critical > high > normal), then timestamp descending, then stable id
    rawItems.sort((a, b) => {
      const rankDiff = (INBOX_PRIORITY_RANK[b.priority] || 0) - (INBOX_PRIORITY_RANK[a.priority] || 0);
      if (rankDiff !== 0) return rankDiff;
      const tsDiff = (b.ts || 0) - (a.ts || 0);
      if (tsDiff !== 0) return tsDiff;
      return String(a.id).localeCompare(String(b.id));
    });

    const counts = createEmptyCounts();
    const priorityCounts = { critical: 0, high: 0, normal: 0 };
    let badgeCount = 0;
    for (const item of rawItems) {
      if (Object.prototype.hasOwnProperty.call(counts, item.type)) {
        counts[item.type] += 1;
      }
      if (Object.prototype.hasOwnProperty.call(priorityCounts, item.priority)) {
        priorityCounts[item.priority] += 1;
      }
      if (isStrongActionItem(item)) {
        badgeCount += 1;
      }
    }

    const snapshot = { items: rawItems, counts, priorityCounts, total: rawItems.length, badgeCount, dismissedCount, updatedAt: now };
    this._dirty = false;
    this._snapshotCache.set(cacheKey, {
      snapshot,
      builtAt: now,
      internalRev: this._internalRev,
      extRev: typeof extRev === "symbol" ? null : extRev,
      extDismissedSize: this._externalDismissedSet ? this._externalDismissedSet.size : -1,
      nextSnoozeExpiry: this._nextSnoozeExpiry(now),
    });
    return snapshot;
  }
}

export function createInboxAggregator(options = {}) {
  return new InboxAggregator(options);
}
