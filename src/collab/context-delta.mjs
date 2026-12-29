/**
 * Hash-Diff incremental chat context snapshot tracker.
 *
 * Eliminates repeated static metadata injection across follow-up turns by
 * caching per-(chatId:memberId) section hashes (header, scaling, batches,
 * watches, members) and emitting only sections whose semantic state actually
 * changed plus incremental timeline messages since `member.lastSeenMsgId`.
 */

import { createHash } from "node:crypto";
import { estimateTokenCount } from "./prompt-engine.mjs";
import { formatDeltaAttachmentTag } from "./turn-trigger-context.mjs";

const DEFAULT_MAX_TRACKED_KEYS = 500;
const DEFAULT_MAX_DELTA_MESSAGES = 20;
const DEFAULT_MAX_MSG_CHARS = 320;

function shortHash(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 16);
}

function cleanInline(value, maxLen = 0) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return maxLen > 0 && s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function lookupMemberState(source, chatId, memberId, key) {
  if (!source) return undefined;
  if (source instanceof Map) {
    if (source.has(key)) return source.get(key);
    if (source.has(memberId)) return source.get(memberId);
    return undefined;
  }
  if (typeof source === "function") {
    try {
      if (source.length === 1) {
        const byKey = source(key);
        return byKey !== undefined ? byKey : source(memberId);
      }
      const byPair = source(chatId, memberId, key);
      if (byPair !== undefined) return byPair;
      return source(key);
    } catch {
      return undefined;
    }
  }
  if (typeof source === "object") {
    if (Object.prototype.hasOwnProperty.call(source, key)) return source[key];
    if (Object.prototype.hasOwnProperty.call(source, memberId)) return source[memberId];
  }
  return undefined;
}

function resolveQueueLength(queueLookup, chatId, memberId, key) {
  const val = lookupMemberState(queueLookup, chatId, memberId, key);
  if (typeof val === "number" && Number.isFinite(val)) return Math.max(0, Math.floor(val));
  if (Array.isArray(val)) return val.length;
  return 0;
}

function resolveEffectiveCwd(chat, member, workspace) {
  const folders = Array.isArray(workspace?.folders) ? workspace.folders : [];
  return String(member?.cwd || chat?.defaultCwd || folders[0] || "").trim();
}

function summarizeWatchCondition(cond, matchMode = "any") {
  const c = cond && typeof cond === "object" ? cond : {};
  const parts = [];
  if (c.urlChanged) parts.push("URL变化");
  if (Array.isArray(c.urlContains) && c.urlContains.length) parts.push(`URL含:${c.urlContains.join("/")}`);
  if (Array.isArray(c.urlNotContains) && c.urlNotContains.length) parts.push(`URL不含:${c.urlNotContains.join("&")}`);
  if (c.urlMatches) parts.push(`URL~/${c.urlMatches}/`);
  if (c.titleChanged) parts.push("标题变化");
  if (Array.isArray(c.titleContains) && c.titleContains.length) parts.push(`标题含:${c.titleContains.join("/")}`);
  if (Array.isArray(c.selector) && c.selector.length) parts.push(`元素:${c.selector.join("/")}`);
  if (Array.isArray(c.selectorGone) && c.selectorGone.length) parts.push(`元素消失:${c.selectorGone.join("&")}`);
  if (Array.isArray(c.text) && c.text.length) parts.push(`文本:${c.text.join("/")}`);
  if (Array.isArray(c.textGone) && c.textGone.length) parts.push(`文本消失:${c.textGone.join("&")}`);
  if (c.js) parts.push("JS真值");
  const sep = String(matchMode || "").toLowerCase() === "all" ? " 且 " : " 或 ";
  return parts.join(sep) || "URL变化";
}

function formatProgressCompact(progress) {
  if (!progress || typeof progress !== "object") return "";
  if (progress.source === "idle" || progress.status === "idle") {
    if (progress.source === "mr" && Number(progress.totalSteps || 0) > 0) {
      const pctVal = progress.percent ?? progress.pct ?? 0;
      return `${Math.round(Number(pctVal))}% · 第${progress.currentStepIndex}/${progress.totalSteps}步: ${progress.currentStepTitle || ""} (已暂停)`;
    }
    return "";
  }

  const totalSteps = Number(progress.totalSteps || 0);
  const rawPct = progress.percent ?? progress.pct;
  const hasPct = rawPct !== undefined && rawPct !== null && Number.isFinite(Number(rawPct));
  const pctNum = hasPct ? Math.round(Number(rawPct)) : null;

  if (totalSteps > 0 && Number(progress.currentStepIndex || 0) > 0 && progress.currentStepTitle) {
    if (progress.status === "queued") return "0% · 排队中";
    if (progress.status === "done") return `100% · 已完成全部${totalSteps}步`;
    if (progress.status === "error") {
      return `${pctNum ?? 0}% · 中断于第${progress.currentStepIndex}/${totalSteps}步: ${progress.currentStepTitle}`;
    }
    if (progress.status === "aborted") {
      return `${pctNum ?? 0}% · 已中止于第${progress.currentStepIndex}/${totalSteps}步: ${progress.currentStepTitle}`;
    }
    const remainAfter = Number(progress.remainingAfterCurrent);
    const remainPart =
      Number.isFinite(remainAfter) && remainAfter > 0
        ? `, 还差${remainAfter}步`
        : progress.remainingSummary
          ? `, ${cleanInline(progress.remainingSummary, 32)}`
          : ", 最后一步";
    return `${pctNum ?? 0}% · 第${progress.currentStepIndex}/${totalSteps}步: ${cleanInline(progress.currentStepTitle, 48)}${remainPart}`;
  }

  if (progress.source === "activity" || totalSteps <= 0) {
    if (progress.status === "queued") return "排队中";
    if (progress.status === "done") return "";
    if (progress.status === "error") {
      const d = cleanInline(progress.currentDetail || "", 48);
      return d && d !== "执行失败" ? `执行失败: ${d}` : "执行失败";
    }
    if (progress.status === "aborted") {
      const d = cleanInline(progress.currentDetail || "", 48);
      return d && d !== "已中止" ? `已中止: ${d}` : "已中止";
    }
  }

  const pctStr = pctNum !== null ? `${pctNum}%` : "";
  const stepText = cleanInline(
    progress.currentStepTitle ||
      progress.currentStep ||
      progress.summary ||
      progress.phaseText ||
      progress.currentDetail ||
      "",
    48,
  );
  const remainText = cleanInline(progress.remainingSummary || "", 32);
  if (pctStr && stepText) {
    return remainText ? `${pctStr} · ${stepText}, ${remainText}` : `${pctStr} · ${stepText}`;
  }
  return pctStr || stepText || remainText;
}

function renderHeaderSection(chat = {}, member = {}, workspace = null) {
  const cwd = resolveEffectiveCwd(chat, member, workspace);
  const wsName = String(workspace?.name || "").trim();
  const wsFolders = Array.isArray(workspace?.folders) ? workspace.folders.filter(Boolean) : [];
  const headParts = [
    `title=${cleanInline(chat.title || "未命名", 80)}`,
    `id=${chat.id || ""}`,
  ];
  if (cwd) headParts.push(`defaultCwd=${cwd}`);
  if (wsName) headParts.push(`workspace=${wsName}`);

  const lines = [`[协作对话] ${headParts.join(" | ")}`];

  if (wsFolders.length > 0) {
    lines.push(`[工作区目录] ${wsFolders.join(", ")}`);
  }
  if (chat.previewDomain) {
    lines.push(`[预览域名] https://${chat.previewDomain}`);
  }
  if (chat.worktree?.worktreePath) {
    lines.push(`[Worktree] ${chat.worktree.worktreePath} (${chat.worktree.branch || "HEAD"})`);
  }
  if (chat.linkedSession?.sessionId) {
    const ls = chat.linkedSession;
    const extParts = [
      `session=${ls.sessionId}`,
      ls.sessionTitle ? `名=${cleanInline(ls.sessionTitle, 40)}` : "",
      ls.channel ? `通道=${ls.channel}` : "",
      ls.lastSenderName
        ? `触发=${ls.lastSenderName}${ls.lastSenderId ? `(${ls.lastSenderId})` : ""}`
        : "",
      ls.lastMsgId ? `msg=${ls.lastMsgId}` : "",
      `自动回发=${ls.autoReplyOnComplete ? "开" : "关"}`,
    ].filter(Boolean);
    lines.push(`[外部会话] ${extParts.join(" | ")}`);
  }

  return lines.join("\n");
}

function renderScalingSection(chat = {}, runtimeLookup = null) {
  const members = Array.isArray(chat.members) ? chat.members : [];
  const scaling = chat.scaling && typeof chat.scaling === "object" ? chat.scaling : {};
  const enabled = scaling.enabled !== undefined ? Boolean(scaling.enabled) : true;
  const maxDev = Number.isFinite(Number(scaling.maxDev)) ? Number(scaling.maxDev) : 4;
  const maxQa = Number.isFinite(Number(scaling.maxQa)) ? Number(scaling.maxQa) : 3;
  const maxDyn = Number.isFinite(Number(scaling.maxTotalDynamic)) ? Number(scaling.maxTotalDynamic) : 8;

  const devs = members.filter((m) => m && m.role === "dev");
  const qas = members.filter((m) => m && m.role === "qa");
  const devBusy = devs.filter((m) => Boolean(lookupMemberState(runtimeLookup, chat.id, m.id, `${chat.id}:${m.id}`)?.busy)).length;
  const qaBusy = qas.filter((m) => Boolean(lookupMemberState(runtimeLookup, chat.id, m.id, `${chat.id}:${m.id}`)?.busy)).length;
  const dynCount = members.filter((m) => m && m.dynamic && !m.builtin && m.role !== "moderator").length;

  return `[扩缩容] ${enabled ? "开" : "关"} | dev ${devs.length}/${maxDev}(忙${devBusy}) | qa ${qas.length}/${maxQa}(忙${qaBusy}) | 动态 ${dynCount}/${maxDyn}`;
}

function collectBatches(chat = {}, activeBatches = []) {
  const merged = [];
  const seen = new Set();
  const pushBatch = (b) => {
    if (!b || typeof b !== "object") return;
    if (!Array.isArray(b.tasks) || b.tasks.length === 0) return;
    const id = String(b.id || `batch_${merged.length}`);
    if (seen.has(id)) return;
    seen.add(id);
    merged.push(b);
  };
  if (chat.activeDispatch) pushBatch(chat.activeDispatch);
  if (Array.isArray(activeBatches)) {
    for (const b of activeBatches) pushBatch(b);
  }
  return merged;
}

function renderBatchesSection(chat = {}, activeBatches = []) {
  const batches = collectBatches(chat, activeBatches);
  if (batches.length === 0) return "";

  const lines = [];
  for (const b of batches) {
    const doneCnt = b.tasks.filter((t) => t && t.status === "done").length;
    lines.push(`[并行批次] ${cleanInline(b.title || b.id, 60)} (${b.status || "running"} ${doneCnt}/${b.tasks.length})`);
    for (const t of b.tasks) {
      if (!t) continue;
      const scope = Array.isArray(t.ownedPaths) && t.ownedPaths.length > 0 ? ` | 路径=${t.ownedPaths.join(",")}` : "";
      const summary = t.taskSummary ? ` | ${cleanInline(t.taskSummary, 72)}` : "";
      lines.push(`- @${t.memberLabel || t.memberId} [${t.status || "pending"}]${scope}${summary}`);
    }
  }
  return lines.join("\n");
}

function renderWatchesSection(activeWatches = []) {
  const list = Array.isArray(activeWatches) ? activeWatches.filter((w) => w && typeof w === "object") : [];
  if (list.length === 0) return "";

  const lines = [`[当前活跃的浏览器监测 (${list.length})]`];
  for (const w of list) {
    const target = w.target === "background" && w.tabId ? `bg/${w.tabId}` : w.target || "bg";
    const owner = w.memberLabel || w.memberId || "Agent";
    const cond = summarizeWatchCondition(w.until, w.matchMode);
    const state = w.pausedForBusy ? "暂挂" : "监测中";
    const parts = [`id=${w.id || "-"}`, `成员=${owner}`, `目标=${target}`, `状态=${state}`, `条件=${cond}`];
    if (w.reason) parts.push(`原因=${cleanInline(w.reason, 48)}`);
    if (w.lastUrl || w.baselineUrl) parts.push(`URL=${w.lastUrl || w.baselineUrl}`);
    lines.push(`- ${parts.join(" | ")}`);
  }
  return lines.join("\n");
}

function renderMembersSection(chat = {}, currentMember = {}, runtimeLookup = null, queueLookup = null, workspace = null) {
  const members = Array.isArray(chat.members) ? chat.members : [];
  if (members.length === 0) return "";

  const memberById = new Map(members.filter(Boolean).map((m) => [m.id, m]));
  const lines = [`[成员 (${members.length})]`];

  for (const m of members) {
    if (!m) continue;
    const isSelf = m.id === currentMember?.id;
    const selfMark = isSelf ? "←你" : "";
    const key = `${chat.id}:${m.id}`;

    if ((m.role === "mr_review" || m.role === "code_review") && m.engine === "mr_gateway" && m.mr) {
      const cp = m.mr.checkpointsSummary
        ? `卡点=${m.mr.checkpointsSummary.allPass ? "过" : "未过"} 核准=${(m.mr.checkpointsSummary.approvedUsers || []).join(",") || "无"}`
        : "卡点=待查";
      const pairedDev = m.pairedDevMemberId ? memberById.get(m.pairedDevMemberId) : null;
      const parts = [
        `@${m.label}(${m.roleTag || "MR"},id=${m.id})${selfMark}`,
        `${m.mr.repoName || ""}!${m.mr.mrId || ""}`,
        m.mr.sourceBranch ? `${m.mr.sourceBranch}->${m.mr.targetBranch || "main"}` : "",
        `status=${m.status || "idle"}`,
        `r=${m.mr.round || 0}`,
        `审=${m.mr.currentReviewer?.name || "待派"}`,
        `autoMerge=${Boolean(m.mr.autoMerge)}`,
        pairedDev ? `dev=@${pairedDev.label}` : "",
        cp,
        m.mr.mrUrl ? `url=${m.mr.mrUrl}` : "",
      ].filter(Boolean);
      lines.push(`- ${parts.join(" | ")}`);
      continue;
    }

    const rt = lookupMemberState(runtimeLookup, chat.id, m.id, key);
    const qLen = resolveQueueLength(queueLookup, chat.id, m.id, key);

    // Note: Intentionally excludes volatile second-by-second elapsed timers (`已运行 Xs`)
    // so the members section hash stays deterministic across follow-up turns.
    let statusDesc = m.status || "idle";
    if (rt?.busy) {
      const act = cleanInline(rt.lastActivity || "", 48);
      const busyBits = [act ? `当前=${act}` : "", qLen > 0 ? `排队=${qLen}` : ""].filter(Boolean);
      statusDesc = busyBits.length > 0 ? `busy(${busyBits.join(",")})` : "busy";
    } else if (qLen > 0) {
      statusDesc = `${statusDesc}(排队=${qLen})`;
    }

    const progressStr = formatProgressCompact(rt?.progress || m.progress);
    const cwd = resolveEffectiveCwd(chat, m, workspace);
    const parts = [
      `@${m.label}(${m.roleTag || m.role || "member"},id=${m.id})${m.dynamic ? "[动]" : ""}${selfMark}`,
      `status=${statusDesc}`,
      progressStr ? `进度=${progressStr}` : "",
      m.specialty ? `专长=${cleanInline(m.specialty, 48)}` : "",
      Array.isArray(m.ownedPaths) && m.ownedPaths.length > 0 ? `路径=${m.ownedPaths.join(",")}` : "",
      m.currentTask ? `任务=${cleanInline(m.currentTask, 64)}` : "",
      cwd && cwd !== resolveEffectiveCwd(chat, currentMember, workspace) ? `cwd=${cwd}` : "",
    ].filter(Boolean);

    if ((m.role === "mr_review" || m.role === "code_review") && m.peerMr) {
      const pm = m.peerMr;
      const peerTag = [
        pm.repoName || "",
        pm.mrId ? `!${pm.mrId}` : "",
        pm.sourceBranch ? `分支=${pm.sourceBranch}` : "",
        m.worktreePath ? `wt=${m.worktreePath}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      if (peerTag) parts.push(`目标=${peerTag}`);
    }

    lines.push(`- ${parts.join(" | ")}`);
  }

  return lines.join("\n");
}

function collectDeltaMessages(chat = {}, member = {}, excludeMsgId = "", maxDeltaMessages = DEFAULT_MAX_DELTA_MESSAGES, maxMsgChars = DEFAULT_MAX_MSG_CHARS) {
  const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
  if (timeline.length === 0) return { text: "", count: 0 };

  let startIdx = 0;
  if (member?.lastSeenMsgId) {
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      if (timeline[i]?.id === member.lastSeenMsgId) {
        startIdx = i + 1;
        break;
      }
    }
  }

  const limit = Math.max(1, Number.isFinite(Number(maxDeltaMessages)) ? Math.floor(Number(maxDeltaMessages)) : DEFAULT_MAX_DELTA_MESSAGES);
  const charCap = Math.max(32, Number.isFinite(Number(maxMsgChars)) ? Math.floor(Number(maxMsgChars)) : DEFAULT_MAX_MSG_CHARS);

  const delta = timeline
    .slice(startIdx)
    .filter((e) => e && e.id !== excludeMsgId && e.sender?.memberId !== member?.id)
    .slice(-limit);

  if (delta.length === 0) return { text: "", count: 0 };

  const lines = [`[增量消息 (${delta.length})]`];
  for (const ev of delta) {
    const tsMs = Number.isFinite(Number(ev.ts)) ? Number(ev.ts) : 0;
    const timeStr = tsMs > 0 ? new Date(tsMs).toTimeString().slice(0, 8) : "--:--:--";
    const who = ev.sender?.label || "系统";
    const sub = ev.subtitle ? `[${ev.subtitle}]` : "";
    const body = [cleanInline(ev.text || "", charCap), formatDeltaAttachmentTag(ev.attachments)].filter(Boolean).join(" ");
    lines.push(`- [${timeStr}] ${who}${sub}: ${body}`);
  }

  return { text: lines.join("\n"), count: delta.length };
}

export class ContextDeltaTracker {
  /**
   * @param {{ maxTrackedKeys?: number, emptyPlaceholder?: string }} [options]
   */
  constructor(options = {}) {
    this._maxTrackedKeys = Math.max(
      16,
      Number.isFinite(Number(options.maxTrackedKeys))
        ? Math.floor(Number(options.maxTrackedKeys))
        : DEFAULT_MAX_TRACKED_KEYS,
    );
    this._emptyPlaceholder = typeof options.emptyPlaceholder === "string" ? options.emptyPlaceholder : "";
    /** @type {Map<string, { headerHash: string, scalingHash: string, batchesHash: string, watchesHash: string, membersHash: string, hadBatches: boolean, hadWatches: boolean, turnCount: number }>} */
    this._cache = new Map();
    this._stats = {
      totalSnapshots: 0,
      fullSnapshots: 0,
      deltaSnapshots: 0,
      emptySnapshots: 0,
      totalSectionsEvaluated: 0,
      totalSectionsSkipped: 0,
      totalEstimatedTokens: 0,
      totalFullEquivalentTokens: 0,
      estimatedTokensSaved: 0,
    };
  }

  _touchCache(key, entry) {
    if (this._cache.has(key)) {
      this._cache.delete(key);
    }
    this._cache.set(key, entry);
    if (this._cache.size > this._maxTrackedKeys) {
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey !== undefined) this._cache.delete(oldestKey);
    }
  }

  /**
   * Build either a compact full snapshot (first turn / forceFull) or a
   * hash-diff delta snapshot containing only changed sections and new messages.
   *
   * @param {object} params
   * @returns {{ text: string, changedSections: string[], deltaCount: number, isEmpty: boolean, estimatedTokens: number }}
   */
  buildSnapshot({
    chat = {},
    member = {},
    excludeMsgId = "",
    runtimeLookup = null,
    queueLookup = null,
    workspace = null,
    activeWatches = [],
    activeBatches = [],
    forceFull = false,
    maxDeltaMessages = DEFAULT_MAX_DELTA_MESSAGES,
    maxMsgChars = DEFAULT_MAX_MSG_CHARS,
  } = {}) {
    const chatId = String(chat?.id || "unknown_chat");
    const memberId = String(member?.id || "unknown_member");
    const key = `${chatId}:${memberId}`;

    const prev = this._cache.get(key) || null;
    const isFull = Boolean(forceFull || !prev);

    const headerText = renderHeaderSection(chat, member, workspace);
    const scalingText = renderScalingSection(chat, runtimeLookup);
    const batchesText = renderBatchesSection(chat, activeBatches);
    const watchesText = renderWatchesSection(activeWatches);
    const membersText = renderMembersSection(chat, member, runtimeLookup, queueLookup, workspace);
    const { text: messagesText, count: deltaCount } = collectDeltaMessages(chat, member, excludeMsgId, maxDeltaMessages, maxMsgChars);

    const nextHashes = {
      headerHash: shortHash(headerText),
      scalingHash: shortHash(scalingText),
      batchesHash: shortHash(batchesText),
      watchesHash: shortHash(watchesText),
      membersHash: shortHash(membersText),
      hadBatches: Boolean(batchesText),
      hadWatches: Boolean(watchesText),
      turnCount: (prev?.turnCount || 0) + 1,
    };

    const fullEquivalentText = [headerText, scalingText, batchesText, watchesText, membersText, messagesText]
      .filter(Boolean)
      .join("\n");
    const fullEquivalentTokens = estimateTokenCount(fullEquivalentText);

    const changedSections = [];
    const outputBlocks = [];
    let sectionsEvaluated = 5;
    let sectionsSkipped = 0;

    if (isFull) {
      if (headerText) {
        outputBlocks.push(headerText);
        changedSections.push("header");
      }
      if (scalingText) {
        outputBlocks.push(scalingText);
        changedSections.push("scaling");
      }
      if (batchesText) {
        outputBlocks.push(batchesText);
        changedSections.push("batches");
      }
      if (watchesText) {
        outputBlocks.push(watchesText);
        changedSections.push("watches");
      }
      if (membersText) {
        outputBlocks.push(membersText);
        changedSections.push("members");
      }
    } else {
      const candidates = [
        { name: "header", hashKey: "headerHash", text: headerText, clearedHint: "" },
        { name: "scaling", hashKey: "scalingHash", text: scalingText, clearedHint: "" },
        {
          name: "batches",
          hashKey: "batchesHash",
          text: batchesText,
          clearedHint: prev.hadBatches ? "[并行批次] 已结束/无进行中批次" : "",
        },
        {
          name: "watches",
          hashKey: "watchesHash",
          text: watchesText,
          clearedHint: prev.hadWatches ? "[浏览器监测] 已清空" : "",
        },
        { name: "members", hashKey: "membersHash", text: membersText, clearedHint: "" },
      ];

      for (const sec of candidates) {
        if (prev[sec.hashKey] === nextHashes[sec.hashKey]) {
          sectionsSkipped += 1;
          continue;
        }
        const block = sec.text || sec.clearedHint;
        if (block) {
          outputBlocks.push(block);
          changedSections.push(sec.name);
        }
      }
    }

    if (messagesText) {
      outputBlocks.push(messagesText);
      changedSections.push("messages");
    }

    this._touchCache(key, nextHashes);

    const isEmpty = outputBlocks.length === 0;
    const text = isEmpty ? this._emptyPlaceholder : outputBlocks.join("\n");
    const estimatedTokens = estimateTokenCount(text);

    this._stats.totalSnapshots += 1;
    if (isFull) {
      this._stats.fullSnapshots += 1;
    } else {
      this._stats.deltaSnapshots += 1;
      if (isEmpty) this._stats.emptySnapshots += 1;
    }
    this._stats.totalSectionsEvaluated += sectionsEvaluated;
    this._stats.totalSectionsSkipped += sectionsSkipped;
    this._stats.totalEstimatedTokens += estimatedTokens;
    this._stats.totalFullEquivalentTokens += fullEquivalentTokens;
    this._stats.estimatedTokensSaved += Math.max(0, fullEquivalentTokens - estimatedTokens);

    return {
      text,
      changedSections,
      deltaCount,
      isEmpty,
      estimatedTokens,
    };
  }

  /**
   * Reset cached hashes for a single `${chatId}:${memberId}` key.
   *
   * @param {string} key
   * @returns {boolean}
   */
  reset(key) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return false;
    return this._cache.delete(cleanKey);
  }

  /**
   * Reset cached hashes for all members belonging to a chat.
   *
   * @param {string} chatId
   * @returns {number} Number of cleared keys
   */
  resetChat(chatId) {
    const prefix = `${String(chatId || "").trim()}:`;
    if (prefix === ":") return 0;
    let removed = 0;
    for (const key of [...this._cache.keys()]) {
      if (key.startsWith(prefix)) {
        this._cache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Return cumulative tracker metrics and cache hit efficiency.
   */
  getStats() {
    const deltaEvaluated = this._stats.deltaSnapshots * 5;
    const hitRatePct =
      deltaEvaluated > 0
        ? Number(((this._stats.totalSectionsSkipped / deltaEvaluated) * 100).toFixed(1))
        : 0;
    const savedPct =
      this._stats.totalFullEquivalentTokens > 0
        ? Number(((this._stats.estimatedTokensSaved / this._stats.totalFullEquivalentTokens) * 100).toFixed(1))
        : 0;

    return {
      trackedKeys: this._cache.size,
      totalSnapshots: this._stats.totalSnapshots,
      fullSnapshots: this._stats.fullSnapshots,
      deltaSnapshots: this._stats.deltaSnapshots,
      emptySnapshots: this._stats.emptySnapshots,
      totalSectionsEvaluated: this._stats.totalSectionsEvaluated,
      totalSectionsSkipped: this._stats.totalSectionsSkipped,
      totalEstimatedTokens: this._stats.totalEstimatedTokens,
      totalFullEquivalentTokens: this._stats.totalFullEquivalentTokens,
      estimatedTokensSaved: this._stats.estimatedTokensSaved,
      hitRatePct,
      savedPct,
    };
  }
}
