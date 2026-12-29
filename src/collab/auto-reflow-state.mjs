/**
 * Pure state machine and helpers for moderator auto-reflow wait barriers,
 * relay baton passing, and reverse-TOCTOU completion tracking.
 * Zero I/O, zero process.env reads.
 */

const MAX_UNOBSERVED_COMPLETIONS = 20;

const WAIT_BARRIER_CLEAR_ACTION_TYPES = new Set([
  "ask_user_question",
  "askUserQuestion",
  "ask_question",
  "browser_watch",
  "mr_control",
]);

export function findLastModeratorTimelineAnchor(chat, modId = "", { excludeMsgId = "" } = {}) {
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  let lastModIdx = -1;
  let lastModTs = 0;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const e = timeline[i];
    if (!e || (excludeMsgId && e.id === excludeMsgId)) continue;
    if (e.kind === "member" && (e.sender?.role === "moderator" || (modId && e.sender?.memberId === modId))) {
      lastModIdx = i;
      lastModTs = Number(e.ts || 0);
      break;
    }
  }
  return { lastModIdx, lastModTs };
}

export function isWaitOrModeratorHandoffAction(actionResults = []) {
  if (!Array.isArray(actionResults)) return false;
  return actionResults.some((r) => {
    if (!r || r.ok !== true) return false;
    const actType = String(r.type || "").trim();
    if (WAIT_BARRIER_CLEAR_ACTION_TYPES.has(actType)) return true;
    return actType === "handoff" && r.role === "moderator";
  });
}

export function buildAutoReflowSummaryPrompt({ chat, member, mod, excludeMsgId = "" } = {}) {
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  const { lastModIdx, lastModTs } = findLastModeratorTimelineAnchor(chat, mod?.id || "", { excludeMsgId });
  const agyMemberIds = new Set(
    (chat?.members || []).filter((m) => m && m.engine === "agy" && m.role !== "moderator").map((m) => m.id),
  );
  const completedEntries = timeline
    .slice(lastModIdx + 1)
    .filter(
      (e) =>
        e &&
        (!excludeMsgId || e.id !== excludeMsgId) &&
        e.kind === "member" &&
        e.level !== "error" &&
        e.sender?.role !== "moderator" &&
        e.sender?.memberId !== mod?.id &&
        (!e.sender?.memberId || agyMemberIds.has(e.sender.memberId) || e.sender.role !== "mr_review"),
    )
    .slice(-12);

  const reportLines = completedEntries.map((e) => {
    const spec = e.sender?.specialty ? `（${e.sender.specialty}）` : "";
    const snip = String(e.text || "").replace(/\s+/g, " ").trim().slice(0, 200) || "（无摘要）";
    return `- @${e.sender?.label || "成员"}${spec}：${snip}`;
  });
  if (reportLines.length === 0) {
    reportLines.push(`- @${member?.label || "子角色"}：已完成`);
  }
  const reflowPrompt = [
    `[子角色完工自动回流：@${member?.label || "子角色"} 已完成，无后续移交]`,
    ...reportLines,
    "",
    "以上子角色已完成且当前无其他运行中或排队中的子任务。请先判断整项任务是否已端到端彻底达标：若仍需测试验收、联调集成、缺陷修复或下一阶段开发，请直接决策并派发下一步，严禁中途停下来向主人汇报或反问“要不要继续”；仅在整项任务端到端彻底达标，或遇到不可逆高危外部操作、显式硬门禁、缺失外部凭据/人工交互时，才向主人总结汇报。",
  ].join("\n");
  return { lastModIdx, lastModTs, reflowPrompt };
}

export function buildWaitBarrierAbortFallbackPrompt({ memberLabel, statusWord = "已中止", reason = "" } = {}) {
  const safeLabel = String(memberLabel || "子角色").trim() || "子角色";
  const safeStatus = String(statusWord || "已中止").trim() || "已中止";
  const safeReason = String(reason || (safeStatus === "已移出" ? "成员已移出" : "手动中止")).trim();
  return [
    `[等待屏障兜底：最后在途子角色 @${safeLabel} ${safeStatus}]`,
    `- @${safeLabel} [${safeStatus}]：${safeReason}`,
    "",
    "当前已无其他运行中或排队中的子任务。若为人工主动叫停/中止/移出则勿擅自重启，请确认状态后向主人简洁汇报；否则请先核查原因并优先自主重排/续推（补派修复、改派角色或调整方案继续闭环，禁中途反问“要不要继续”）；仅当真实阻塞于不可逆高危外部操作、显式硬门禁或缺失外部凭据/人工交互时，才向主人汇报请求裁决。",
  ].join("\n");
}

export class AutoReflowState {
  constructor() {
    /** @type {Map<string, { reason: "moderator_yield" | "auto_reflow_relay", armedAt: number, lastModIdx: number, lastModTs: number }>} */
    this._waitBarriers = new Map();
    /** @type {Map<string, { turnSeq: number, startedAt: number, hadActiveWorkersAtStart: boolean, isAutoHandoffTurn: boolean, savedWaitBarrier: object|null, unobservedCompletions: Array<{ memberId: string, memberLabel: string, completedAt: number, isAutoHandoff: boolean }> }>} */
    this._modTurnSnapshots = new Map();
  }

  armWaitBarrier(chatId, { reason = "moderator_yield", armedAt = Date.now(), lastModIdx = -1, lastModTs = 0 } = {}) {
    if (!chatId) return null;
    const normalizedReason = reason === "auto_reflow_relay" ? "auto_reflow_relay" : "moderator_yield";
    const entry = {
      reason: normalizedReason,
      armedAt: Number(armedAt) || Date.now(),
      lastModIdx: Number.isInteger(lastModIdx) ? lastModIdx : -1,
      lastModTs: Number(lastModTs) || 0,
    };
    this._waitBarriers.set(chatId, entry);
    return entry;
  }

  getWaitBarrier(chatId) {
    return chatId ? this._waitBarriers.get(chatId) || null : null;
  }

  hasWaitBarrier(chatId) {
    return Boolean(chatId && this._waitBarriers.has(chatId));
  }

  consumeWaitBarrier(chatId) {
    if (!chatId) return null;
    const entry = this._waitBarriers.get(chatId) || null;
    this._waitBarriers.delete(chatId);
    return entry;
  }

  clearWaitBarrier(chatId) {
    if (!chatId) return false;
    const deleted = this._waitBarriers.delete(chatId);
    const snap = this._modTurnSnapshots.get(chatId) || null;
    if (snap?.savedWaitBarrier) {
      snap.savedWaitBarrier = null;
      return true;
    }
    return deleted;
  }

  beginModeratorTurn(chatId, { turnSeq = 0, startedAt = Date.now(), hadActiveWorkersAtStart = false, isAutoHandoffTurn = false } = {}) {
    if (!chatId) return null;
    const savedWaitBarrier = this._waitBarriers.get(chatId) || null;
    this._waitBarriers.delete(chatId);
    const snap = {
      turnSeq: Number(turnSeq) || 0,
      startedAt: Number(startedAt) || Date.now(),
      hadActiveWorkersAtStart: Boolean(hadActiveWorkersAtStart),
      isAutoHandoffTurn: Boolean(isAutoHandoffTurn),
      savedWaitBarrier,
      unobservedCompletions: [],
    };
    this._modTurnSnapshots.set(chatId, snap);
    return snap;
  }

  hasActiveModeratorTurn(chatId) {
    return Boolean(chatId && this._modTurnSnapshots.has(chatId));
  }

  getModeratorTurnSnapshot(chatId) {
    return chatId ? this._modTurnSnapshots.get(chatId) || null : null;
  }

  recordWorkerCompletionDuringModeratorTurn(
    chatId,
    { memberId = "", memberLabel = "", completedAt = Date.now(), isAutoHandoff = false } = {},
  ) {
    const snap = chatId ? this._modTurnSnapshots.get(chatId) : null;
    if (!snap) return false;
    const record = {
      memberId: String(memberId || ""),
      memberLabel: String(memberLabel || "子角色"),
      completedAt: Number(completedAt) || Date.now(),
      isAutoHandoff: Boolean(isAutoHandoff),
    };
    if (record.memberId) {
      const idx = snap.unobservedCompletions.findIndex((item) => item.memberId === record.memberId);
      if (idx >= 0) snap.unobservedCompletions.splice(idx, 1);
    }
    snap.unobservedCompletions.push(record);
    if (snap.unobservedCompletions.length > MAX_UNOBSERVED_COMPLETIONS) {
      snap.unobservedCompletions.splice(0, snap.unobservedCompletions.length - MAX_UNOBSERVED_COMPLETIONS);
    }
    return true;
  }

  finishModeratorTurn(chatId, turnSeq, { restoreBarrier = false } = {}) {
    if (!chatId) return null;
    const snap = this._modTurnSnapshots.get(chatId) || null;
    if (!snap) return null;
    if (turnSeq !== undefined && turnSeq !== null && snap.turnSeq !== Number(turnSeq)) {
      return null;
    }
    this._modTurnSnapshots.delete(chatId);
    if (restoreBarrier && snap.savedWaitBarrier && !this._waitBarriers.has(chatId)) {
      this._waitBarriers.set(chatId, snap.savedWaitBarrier);
    }
    return snap;
  }

  clearChat(chatId) {
    if (!chatId) return;
    this._waitBarriers.delete(chatId);
    this._modTurnSnapshots.delete(chatId);
  }

  clearAll() {
    this._waitBarriers.clear();
    this._modTurnSnapshots.clear();
  }

  evaluateWorkerCompletion({
    chatId,
    isAutoHandoff = false,
    isMrMerged = false,
    hasDeferredReflowAction = false,
    explicitWaitOrModHandoff = false,
    selfQueueLen = 0,
    hasOtherActiveWorkers = false,
    hasRunningBatches = false,
  } = {}) {
    if (hasDeferredReflowAction) {
      return { action: "suppress", clearBarrier: Boolean(explicitWaitOrModHandoff) };
    }
    const existingBarrier = this.getWaitBarrier(chatId);
    const isBaseEligible = Boolean(isAutoHandoff || isMrMerged);
    const isEligible = isBaseEligible || Boolean(existingBarrier);
    if (!isEligible) {
      return {
        action: this.hasActiveModeratorTurn(chatId) ? "ignore_and_record" : "ignore",
        clearBarrier: false,
      };
    }
    if (Number(selfQueueLen) > 0 || hasOtherActiveWorkers || hasRunningBatches) {
      const reason =
        existingBarrier?.reason === "moderator_yield" && !isBaseEligible
          ? "moderator_yield"
          : "auto_reflow_relay";
      return { action: "defer_relay", reason };
    }
    return { action: "reflow" };
  }

  evaluateModeratorTurnEnd({
    chatId,
    turnSeq,
    ok = false,
    handedOffToWorker = false,
    hasDeferredReflowAction = false,
    clearBarrierOnDefer = false,
    modQueueLen = 0,
    hasActiveWorkers = false,
    hasRunningBatches = false,
    hasPendingReflow = false,
    hasDeferredBatchFallback = false,
  } = {}) {
    const snap = this.finishModeratorTurn(chatId, turnSeq);
    if (!ok) {
      return { action: "none", clearBarrier: false, snapshot: snap };
    }
    if (handedOffToWorker) {
      return { action: "none", clearBarrier: true, snapshot: snap };
    }
    if (hasDeferredReflowAction) {
      return { action: "none", clearBarrier: Boolean(clearBarrierOnDefer), snapshot: snap };
    }
    if (Number(modQueueLen) > 0) {
      return { action: "none", clearBarrier: false, snapshot: snap };
    }
    const observingWorkers = Boolean(snap?.hadActiveWorkersAtStart || snap?.isAutoHandoffTurn);
    if (hasActiveWorkers || hasRunningBatches) {
      if (hasPendingReflow && !hasDeferredBatchFallback) {
        return { action: "arm_barrier", reason: "auto_reflow_relay", snapshot: snap };
      }
      if (!observingWorkers) {
        return { action: "none", clearBarrier: false, snapshot: snap };
      }
      return { action: "arm_barrier", reason: "moderator_yield", snapshot: snap };
    }
    if (hasPendingReflow) {
      return { action: "none", clearBarrier: false, snapshot: snap };
    }
    if (
      snap &&
      snap.unobservedCompletions.length > 0 &&
      (observingWorkers || snap.unobservedCompletions.some((c) => c.isAutoHandoff))
    ) {
      return {
        action: "reflow_unobserved",
        unobservedCompletions: snap.unobservedCompletions,
        clearBarrier: true,
        snapshot: snap,
      };
    }
    return { action: "none", clearBarrier: false, snapshot: snap };
  }

  evaluateModeratorZombieRecovery({
    chatId,
    snapshot = null,
    canRestoreBarrier = false,
    skipDrain = false,
    queuedLen = 0,
    hasActiveWorkers = false,
    hasRunningBatches = false,
    hasPendingReflow = false,
    hasDeferredBatchFallback = false,
  } = {}) {
    if (!canRestoreBarrier || skipDrain || Number(queuedLen) > 0 || this.hasActiveModeratorTurn(chatId)) {
      return { action: "none", clearBarrier: false, clearStaleDeferredFallback: false, snapshot };
    }
    if (hasActiveWorkers || hasRunningBatches) {
      return { action: "none", clearBarrier: false, clearStaleDeferredFallback: false, snapshot };
    }
    const clearStaleDeferredFallback = Boolean(hasPendingReflow && hasDeferredBatchFallback);
    const hasBlockingPendingReflow = Boolean(hasPendingReflow && !hasDeferredBatchFallback);
    const unobserved = Array.isArray(snapshot?.unobservedCompletions) ? snapshot.unobservedCompletions : [];
    if (unobserved.length > 0) {
      const isEligible = Boolean(
        snapshot.savedWaitBarrier ||
          snapshot.hadActiveWorkersAtStart ||
          snapshot.isAutoHandoffTurn ||
          unobserved.some((c) => c.isAutoHandoff),
      );
      if (isEligible) {
        return {
          action: "reflow_unobserved",
          unobservedCompletions: unobserved,
          lastCompletion: unobserved[unobserved.length - 1],
          clearBarrier: true,
          clearStaleDeferredFallback,
          snapshot,
        };
      }
    }
    const restoredBarrier = snapshot?.savedWaitBarrier || null;
    if (!hasBlockingPendingReflow && restoredBarrier && this.getWaitBarrier(chatId) === restoredBarrier) {
      return { action: "clear_orphan_barrier", clearBarrier: true, clearStaleDeferredFallback, snapshot };
    }
    return { action: "none", clearBarrier: false, clearStaleDeferredFallback, snapshot };
  }
}
