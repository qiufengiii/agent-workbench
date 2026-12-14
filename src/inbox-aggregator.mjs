/**
 * Inbox Aggregator — aggregates actionable items requiring user attention across
 * active collaboration chats, pending permission approvals, MR review states,
 * member errors, completed parallel dispatch batches, and failed automation runs.
 *
 * Zero external dependencies.
 */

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

const VALID_PRIORITIES = new Set(["critical", "high", "normal"]);

const TERMINAL_MR_STATUSES = new Set(["merged", "closed", "done", "cancelled", "canceled"]);
const ATTENTION_MR_STATUSES = new Set([
  "failed",
  "error",
  "blocked",
  "needs_attention",
  "waiting_approval",
  "needs_review",
  "ready_to_merge",
  "approved",
  "merging",
  "paused",
]);
const MEMBER_ERROR_STATUSES = new Set(["error", "failed", "interrupted"]);
const DONE_BATCH_STATUSES = new Set(["completed", "partial_failed", "done", "failed"]);

function safeCallList(fn) {
  if (typeof fn !== "function") return [];
  try {
    const res = fn();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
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

function getChatTitle(chat) {
  return cleanText(chat?.title || chat?.name || chat?.id || "未命名对话", 120);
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

function summarizeCheckpoints(cp) {
  if (!cp || typeof cp !== "object") return null;
  const approvedUsers = Array.isArray(cp.approvedUsers) ? cp.approvedUsers.filter(Boolean) : [];
  const failedList = Array.isArray(cp.failed)
    ? cp.failed
    : Array.isArray(cp.failedCheckpoints)
      ? cp.failedCheckpoints
      : [];
  const failedCount = Number.isFinite(Number(cp.failedCount))
    ? Number(cp.failedCount)
    : failedList.length;
  const unresolvedCount = Number.isFinite(Number(cp.unresolvedCount))
    ? Number(cp.unresolvedCount)
    : Number.isFinite(Number(cp.unresolvedComments))
      ? Number(cp.unresolvedComments)
      : 0;
  return {
    allPass: cp.allPass === true,
    explicitFail: cp.allPass === false,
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
  const repoName = cleanText(mr.repoName || "", 60);
  const mrId = cleanText(mr.mrId || "", 32);
  const mrTag = [repoName, mrId ? `!${mrId}` : ""].filter(Boolean).join(" ").trim();
  const mrTitle = cleanText(mr.title || "", 120);
  const mrUrl = String(mr.mrUrl || mr.url || "").trim();
  const lastError = cleanText(mr.lastError || member.lastError || "", 240);
  const cp = summarizeCheckpoints(mr.checkpointsSummary || mr.checkpoints);

  let reason = "";
  let priority = "high";
  let actionLabel = "查看 MR";

  if (status === "failed" || status === "error" || lastError) {
    reason = lastError ? `MR 异常：${lastError}` : "MR 评审/合并流程异常，需人工介入";
    actionLabel = "处理异常";
  } else if (cp?.allPass) {
    if (mr.autoMerge === false || status === "approved" || status === "ready_to_merge" || status === "merging") {
      reason = `卡点已全部通过${cp.approvedUsers.length ? `（已核准：${cp.approvedUsers.join("、")}）` : ""}，待确认合入`;
      actionLabel = "确认合入";
    } else {
      reason = `卡点已全部通过${cp.approvedUsers.length ? `（${cp.approvedUsers.join("、")}）` : ""}，等待合入收尾`;
      actionLabel = "查看合入";
    }
  } else if (mr.deepAuditMode === true || status === "blocked" || status === "needs_attention") {
    reason =
      mr.deepAuditMode === true
        ? "MR 多轮评审触发熔断，需要全局复盘与人工决策"
        : "MR 评审存在阻塞项，需要介入处理";
    actionLabel = "介入处理";
  } else if (status === "waiting_approval" || status === "needs_review" || mr.needsApproval === true) {
    reason = isPeer ? "他人 MR 评审已完成/待你核准" : "MR 等待核准确认";
    actionLabel = "去核准";
  } else if (status === "paused") {
    reason = "MR 自动跟进已暂停，等待恢复或人工处理";
    actionLabel = "查看进度";
  } else if (cp?.explicitFail) {
    const parts = [];
    if (cp.failedCount > 0) parts.push(`${cp.failedCount} 项卡点未过`);
    if (cp.unresolvedCount > 0) parts.push(`${cp.unresolvedCount} 条未解决评论`);
    if (!parts.length) parts.push("存在未通过卡点或待核准项");
    reason = `MR ${parts.join(" · ")}`;
    actionLabel = "查看卡点";
  } else if (ATTENTION_MR_STATUSES.has(status)) {
    reason = `MR 状态：${status}`;
  } else {
    return null;
  }

  return {
    mrTag,
    mrId,
    repoName,
    mrTitle,
    mrUrl,
    reason,
    priority,
    actionLabel,
    isPeer,
    status,
    allPass: Boolean(cp?.allPass),
    autoMerge: mr.autoMerge !== undefined ? Boolean(mr.autoMerge) : undefined,
    round: Number(mr.round || 0),
  };
}

export class InboxAggregator {
  constructor(options = {}) {
    this._getChats = typeof options.getChats === "function" ? options.getChats : () => [];
    this._getPendingApprovals =
      typeof options.getPendingApprovals === "function" ? options.getPendingApprovals : () => [];
    this._getRecentAutomationRuns =
      typeof options.getRecentAutomationRuns === "function"
        ? options.getRecentAutomationRuns
        : () => [];
    this._now = typeof options.now === "function" ? options.now : () => Date.now();

    if (options.dismissedSet instanceof Set) {
      this._dismissed = options.dismissedSet;
    } else if (Array.isArray(options.dismissedSet)) {
      this._dismissed = new Set(options.dismissedSet.map((v) => String(v || "").trim()).filter(Boolean));
    } else {
      this._dismissed = new Set();
    }
  }

  dismiss(itemId) {
    const key = String(itemId || "").trim();
    if (!key) return false;
    this._dismissed.add(key);
    return true;
  }

  undismiss(itemId) {
    const key = String(itemId || "").trim();
    if (!key) return false;
    return this._dismissed.delete(key);
  }

  isDismissed(itemId) {
    const key = String(itemId || "").trim();
    if (!key) return false;
    return this._dismissed.has(key);
  }

  clearDismissed() {
    const prevSize = this._dismissed.size;
    this._dismissed.clear();
    return prevSize;
  }

  getDismissedIds() {
    return Array.from(this._dismissed);
  }

  buildSnapshot({ includeDismissed = false } = {}) {
    const chats = safeCallList(this._getChats);
    const externalApprovals = safeCallList(this._getPendingApprovals);
    const automationRuns = safeCallList(this._getRecentAutomationRuns);

    const rawItems = [];
    const seenIds = new Set();
    const chatTitleById = new Map();

    const pushItem = (item) => {
      if (!item || !item.id || seenIds.has(item.id)) return;
      seenIds.add(item.id);
      if (!includeDismissed && this._dismissed.has(item.id)) return;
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
      const chatUpdatedAt = toTimestamp(chat.updatedAt || chat.lastMessagePreview?.ts || chat.createdAt);

      // 1a. pending_question (AskUserQuestion waiting for user answer)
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
          },
        });
      }

      // 1b. Collect any embedded chat.pendingApprovals (deduped with global getPendingApprovals below)
      if (Array.isArray(chat.pendingApprovals)) {
        for (const ap of chat.pendingApprovals) {
          if (!ap || typeof ap !== "object") continue;
          const apId = cleanText(ap.id || ap.requestId || "", 120);
          const dedupKey = apId || `${chatId}:${ap.tool || ap.action || ""}:${ap.createdAt || 0}`;
          if (seenApprovalKeys.has(dedupKey)) continue;
          seenApprovalKeys.add(dedupKey);
          collectedApprovals.push({ ...ap, chatId: ap.chatId || chatId, chatTitle: ap.chatTitle || chatTitle });
        }
      }

      // 1c. mr_attention & 1d. member_error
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

      for (const m of members) {
        if (!m || typeof m !== "object") continue;
        const memberId = String(m.id || m.label || "");
        if (mrCapturedMemberIds.has(memberId)) continue;
        const status = String(m.status || "").trim().toLowerCase();
        if (!MEMBER_ERROR_STATUSES.has(status)) continue;

        const memberLabel = cleanText(m.label || m.roleTag || m.role || "角色", 60);
        const errDetail = cleanText(
          m.lastError || m.error || m.runtime?.lastError || m.runtime?.lastActivity || "",
          220,
        );
        const isInterrupted = status === "interrupted";
        const title = isInterrupted ? `@${memberLabel} 执行中断` : `@${memberLabel} 执行报错`;
        const subtitle =
          errDetail || (isInterrupted ? "角色任务在断点处中断，等待恢复或重派" : "角色运行异常，需排查并重试");
        const ts =
          toTimestamp(m.lastErrorAt || m.updatedAt || m.runtime?.startedAt || m.createdAt) || chatUpdatedAt;

        pushItem({
          id: `member_error:${chatId}:${memberId}`,
          type: "member_error",
          priority: "high",
          chatId,
          chatTitle,
          title,
          subtitle,
          ts,
          createdAt: ts,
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

      // 1e. batch_done (completed / partial_failed parallel dispatch batches awaiting acceptance)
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

      // Also scan recent timeline dispatch_batch_done system events if not already present
      const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
      for (let i = timeline.length - 1; i >= 0 && i >= timeline.length - 30; i--) {
        const entry = timeline[i];
        if (entry?.meta?.eventType === "dispatch_batch_done" && entry.meta.batchId) {
          const failedCount = Number(entry.meta.failed || 0);
          const abortedCount = Number(entry.meta.aborted || 0);
          addBatchCandidate({
            id: entry.meta.batchId,
            title: entry.meta.title || "并行分工批次",
            status: failedCount > 0 || abortedCount > 0 ? "partial_failed" : "completed",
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
        if (!DONE_BATCH_STATUSES.has(bStatus)) continue;
        const batchId = cleanText(batch.id || batch.batchId, 120);
        const tasks = Array.isArray(batch.tasks) ? batch.tasks : [];
        const total = Number.isFinite(Number(batch.total)) && Number(batch.total) > 0 ? Number(batch.total) : tasks.length;
        const completed =
          Number.isFinite(Number(batch.completed))
            ? Number(batch.completed)
            : tasks.filter((t) => t?.status === "done" || t?.status === "completed").length;
        const failed =
          Number.isFinite(Number(batch.failed))
            ? Number(batch.failed)
            : tasks.filter((t) => t?.status === "error" || t?.status === "failed").length;
        const aborted =
          Number.isFinite(Number(batch.aborted))
            ? Number(batch.aborted)
            : tasks.filter((t) => t?.status === "aborted").length;

        const hasFailure = bStatus === "partial_failed" || bStatus === "failed" || failed > 0 || aborted > 0;
        const batchTitle = cleanText(batch.title || batch.planTitle || "并行分工批次", 100);
        const summaryParts = [];
        if (total > 0) summaryParts.push(`${completed}/${total} 完成`);
        if (failed > 0) summaryParts.push(`${failed} 失败`);
        if (aborted > 0) summaryParts.push(`${aborted} 中止`);
        const ts = toTimestamp(batch.completedAt || batch.finishedAt || batch.updatedAt || batch.ts) || chatUpdatedAt;

        pushItem({
          id: `batch:${chatId}:${batchId}`,
          type: "batch_done",
          priority: normalizePriority(batch.priority, hasFailure ? "high" : "normal"),
          chatId,
          chatTitle,
          title: `批次「${batchTitle}」${hasFailure ? "已结束（含异常）" : "已完成待验收"}`,
          subtitle: summaryParts.join(" · ") || "并行任务已全部收口，等待核验结果",
          ts,
          createdAt: ts,
          actionLabel: "去验收",
          meta: {
            batchId,
            status: bStatus,
            total,
            completed,
            failed,
            aborted,
            partialFailed: hasFailure,
          },
        });
      }
    }

    // 2. pending_approval (permission approvals from getPendingApprovals + embedded chat approvals)
    for (const ap of externalApprovals) {
      if (!ap || typeof ap !== "object") continue;
      const apId = cleanText(ap.id || ap.requestId || "", 120);
      const dedupKey = apId || `${ap.chatId || ""}:${ap.tool || ap.action || ""}:${ap.createdAt || 0}`;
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
      const commandPreview = cleanText(ap.command || ap.target || ap.summary || ap.reason || ap.description || "", 200);
      const risk = String(ap.risk || ap.riskLevel || "").trim().toLowerCase();
      const title = cleanText(ap.title, 120) || `待审批：${toolName}`;
      const subtitleParts = [];
      if (ap.memberLabel) subtitleParts.push(`@${cleanText(ap.memberLabel, 40)}`);
      if (risk) subtitleParts.push(`风险 ${risk}`);
      if (commandPreview) subtitleParts.push(commandPreview);
      const ts = toTimestamp(ap.createdAt || ap.requestedAt || ap.ts) || this._now();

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
          tool: toolName,
          risk,
          command: commandPreview,
          memberId: String(ap.memberId || ""),
          memberLabel: cleanText(ap.memberLabel || "", 40),
        },
      });
    }

    // 3. automation_failed (failed scheduled automation runs)
    for (let i = 0; i < automationRuns.length; i++) {
      const run = automationRuns[i];
      if (!run || typeof run !== "object") continue;
      const runStatus = String(run.status || "").trim().toLowerCase();
      const isFailed =
        runStatus === "failed" ||
        runStatus === "error" ||
        runStatus === "timeout" ||
        run.ok === false;
      if (!isFailed) continue;

      const automationId = cleanText(run.taskId || run.automationId || run.jobId || "", 100);
      const runId = cleanText(
        run.id || run.runId || `${automationId || "auto"}_${run.finishedAt || run.startedAt || i}`,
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
      const ts = toTimestamp(run.finishedAt || run.completedAt || run.updatedAt || run.startedAt || run.ts);

      pushItem({
        id: `automation:${runId}`,
        type: "automation_failed",
        priority: normalizePriority(run.priority, "high"),
        chatId,
        chatTitle,
        title: `定时任务「${automationName}」执行失败`,
        subtitle: errMsg,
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
    for (const item of rawItems) {
      if (Object.prototype.hasOwnProperty.call(counts, item.type)) {
        counts[item.type] += 1;
      }
      if (Object.prototype.hasOwnProperty.call(priorityCounts, item.priority)) {
        priorityCounts[item.priority] += 1;
      }
    }

    return {
      items: rawItems,
      counts,
      priorityCounts,
      total: rawItems.length,
      updatedAt: this._now(),
    };
  }
}

export function createInboxAggregator(options = {}) {
  return new InboxAggregator(options);
}
