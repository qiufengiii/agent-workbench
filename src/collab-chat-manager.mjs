import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAgyPermissionArgs,
  extractTurnUsage,
  resolveContextWindowMax,
  summarizeWorkLogDiffStats,
} from "./agy-pool.mjs";
import {
  applyModeChangeToPendingApprovals,
  buildMemberTurnPermissionHook,
  cancelMemberPendingApprovals,
  createCollabAgySession,
  createPooledAgySessionFromProfile,
  shouldEnableInteractivePermission,
  syncTurnApprovalProgress,
} from "./collab/permission-wiring.mjs";
import { bindPeerWorktreeToMember, clearPeerWorktreeRef, collectCleanupPeerWorktrees, collectMemberExtraReadDirs, collectPeerWorktreeOccupiedPaths, isPeerReviewMember, mergeEffectiveAddDirs, pruneMissingPeerWorktrees, recordChatPeerWorktree, resolveMemberPermissionProfile, resolveMemberProtectedPaths } from "./collab/peer-worktree-binding.mjs";
import {
  DEFAULT_PROVIDER_ID,
  VALID_EFFORT_LEVELS,
  defaultProviderRegistry,
  expandHomePath,
  normalizeProvidersConfig,
  resolveBinaryPath,
  resolveCanonicalProviderBin,
} from "./provider-adapter.mjs";
import { PERMISSION_MODES, PermissionGuard, normalizePermissionMode } from "./permission-guard.mjs";
import { CheckpointManager, buildCompactPrompt, buildForkChatData } from "./checkpoint-manager.mjs";
import { parseJsonFromLlmText } from "./agent-runner.mjs";
import {
  DEFAULT_PREVIEW_DOMAIN_SUFFIX,
  buildDefaultPreviewDomain,
  normalizePreviewDomain,
} from "./resource-manager.mjs";
import { ChatStore, compareChatsDesc } from "./chat-store.mjs";
import { compileComposerContextBlock } from "./composer-context.mjs";
import {
  areAllTargetsBusyOrQueued,
  commitDeferredOwnerEntry,
  createDeferredOwnerState,
  getRemovedQueuedJobEditPayload,
  hasAnyBusyOrQueuedTarget,
  isMemberBusyOrQueued,
  normalizeQueueDeliveryMode,
  restoreDeferredOwnerStateFromCheckpoint,
  serializeDeferredOwnerEntry,
} from "./collab/deferred-owner-message.mjs";
import { resolveProjectGroup } from "./project-grouping.mjs";
import { WORKSPACE_NONE, invalidateDirCache, isExistingDir, isPathInsideFolder, normalizeWorkspaceFolderPath } from "./workspace-store.mjs";
import {
  computeMemberProgress,
  formatProgressInlineSummary,
  normalizePlanSteps,
  sanitizeMemberProgress,
} from "./member-progress.mjs";
import {
  DEFAULT_VERIFY_MAX_ATTEMPTS,
  automationCreationIntent,
  createVerificationState,
  inspectTurnCompletion,
  isNonRetryableError,
} from "./turn-completion-guard.mjs";
import { parseStrictIntervalMinutes } from "./automation-store.mjs";
import {
  buildChatReferenceContext,
  formatChatLookupResultForPrompt,
  formatChatRefsForPrompt,
  normalizeChatRefAttachment,
  searchReferenceableChats,
} from "./chat-reference.mjs";
import { normalizeMemoryConfig } from "./memory-store.mjs";
import { formatMemoryLookupResultForPrompt, resolveChatRepoKey, retrieveMemories } from "./memory-retriever.mjs";
import {
  MAX_INJECTED_MEMORIES_LOG,
  handleSaveMemoryWithDedupe,
  normalizeInjectedMemoryIds,
  runTurnMemoryRecall,
  seedMemberInjectedMemoryIds,
} from "./memory/turn-memory-injector.mjs";
import {
  formatAskUserAnswerText,
  generateAskUserQuestionId,
  normalizeAskUserAnswers,
  normalizeAskUserQuestionPayload,
  summarizeAskUserQuestion,
} from "./ask-user-question.mjs";
import { resolveRepoRoleRules } from "./repo-role-rules.mjs";
import { formatActiveWatchesPromptBlock, formatWatchTriggerPrompt } from "./browser-watcher.mjs";
import {
  NEXT_STEPS_ACTION_PROMPT,
  NEXT_STEPS_ACTION_TYPES,
  NEXT_STEPS_GUIDANCE_PROMPT,
  extractNextStepsFromActions,
  resolveMessageNextSteps,
} from "./next-steps.mjs";
import {
  buildPreviewPolicyLine,
  compileIncrementalCapabilityPrompt,
  compileRoleSystemPrompt,
  estimateTokenCount,
} from "./collab/prompt-engine.mjs";
import {
  detectZombieBusyReason,
  ensureTurnRunningState,
  isZombieRecoveredTurn,
  needsImmediateZombieSweep,
  resetRuntimeForZombieRecovery,
  terminateZombieResources,
} from "./collab/zombie-watchdog.mjs";
import { ContextDeltaTracker } from "./collab/context-delta.mjs";
import { appendMissingAttachmentBlocks, buildJobSnippet, buildResumeFallbackPrompt, formatDeltaAttachmentTag, resolveCheckpointTriggerPrompt, resolveJobAttachments } from "./collab/turn-trigger-context.mjs";
import { CORE_GROUP_ACTION_TYPES, buildUnknownActionResult, collectPluginGroupActionTypes, findExecutablePluginGroupAction } from "./collab/group-action-catalog.mjs";
import {
  buildAllocateDedupResult,
  checkAllocateRolesSpawnCap,
  dedupeAllocateRolesActions,
  extractAllocateRolesMeta,
  findDuplicateAllocationRecord,
  prepareAllocateRolesItems,
  resolveAllocateRolesPlan,
  selectLeastLoadedMember,
  selectReusableIdleMember,
  storeSourceEntryAllocationRecord,
} from "./collab/allocate-roles-helper.mjs";
import { AutoReflowState, buildAutoReflowSummaryPrompt, buildWaitBarrierAbortFallbackPrompt, findLastModeratorTimelineAnchor, isWaitOrModeratorHandoffAction } from "./collab/auto-reflow-state.mjs";
import { resolveOwnerRouting, stripMentionsFromOwnerText } from "./collab/mention-routing.mjs";
import { classifyTaskTier, resolveTieredModelConfig } from "./collab/fast-routing.mjs";
import { createAgyConversationCleaner } from "./collab/agy-conversation-cleanup.mjs";
import { collectMemberRemovalDirs } from "./volatile-media-archiver.mjs";
import { SessionPoolManager, buildProfileKey } from "./runtime/session-pool-manager.mjs";
import { AsyncCheckpointScheduler } from "./transport/async-checkpoint.mjs";
import { PerfMetricsCollector } from "./transport/perf-metrics.mjs";
import { computeWorkLogPatch } from "./transport/sse-delta-bus.mjs";
import { createCollabPerfBridge } from "./transport/collab-perf-bridge.mjs";
import { createTurnUsageDeltaTracker, resolveLedgerTurnMetrics } from "./usage/index.mjs";

export const ACTIVE_MR_STATUSES = new Set(["queued", "preparing", "reviewing", "fixing", "merging"]);

function getReviewerId(reviewer) {
  if (!reviewer) return "";
  if (typeof reviewer === "string") return reviewer.trim();
  if (reviewer.id) return String(reviewer.id).trim();
  if (reviewer.userId) return String(reviewer.userId).trim();
  if (reviewer.uid) return String(reviewer.uid).trim();
  for (const [key, val] of Object.entries(reviewer)) {
    if (val && /userid$/i.test(key)) return String(val).trim();
  }
  return "";
}

function formatReviewAuthor(detail = {}) {
  if (!detail || typeof detail !== "object") return "";
  const author = detail.author ?? detail.creator ?? detail.user ?? null;
  if (author && typeof author === "object") {
    const name = String(author.name || author.displayName || author.realName || "").trim();
    const username = String(author.username || author.userName || author.login || author.account || "").trim();
    if (name && username && name !== username) return `${name}（${username}）`;
    if (name || username) return name || username;
    const email = String(author.email || "").trim();
    if (email.includes("@")) return email.split("@")[0];
  } else if (typeof author === "string" && author.trim()) {
    return author.trim();
  }
  return String(detail.authorName || detail.creatorName || "").trim();
}

function isAuthorMatchingAccount(authorRaw, { myUserName = "", myDisplayName = "" } = {}) {
  const raw = String(authorRaw || "").trim();
  if (!raw) return false;
  const uname = String(myUserName || "").trim();
  const dname = String(myDisplayName || "").trim();
  if (uname) {
    const esc = uname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|[\\s(（])${esc}(?:$|[\\s)）])`, "i");
    if (re.test(raw)) return true;
  }
  if (dname) {
    const beforeParen = raw.split(/[（(]/)[0].trim();
    if (beforeParen === dname || raw === dname) return true;
  }
  return false;
}

function firstNonEmpty(...values) {
  for (const val of values) {
    if (val === undefined || val === null) continue;
    const str = String(val).trim();
    if (str) return str;
  }
  return "";
}

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val !== "string") continue;
    const str = val.trim();
    if (str) return str;
  }
  return "";
}

function copyCustomUserIdFields(target, sourceObj) {
  if (!sourceObj || typeof sourceObj !== "object" || Array.isArray(sourceObj)) return;
  for (const [key, val] of Object.entries(sourceObj)) {
    if (/userid$/i.test(key) && val !== undefined && val !== null) {
      const str = String(val).trim();
      if (str) target[key] = str;
    }
  }
}

function hasMentionTargetId(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  return Boolean(target.isAll || getReviewerId(target));
}

function hasValidMentionTarget(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  return Boolean(target.isAll || getReviewerId(target) || firstNonEmpty(target.name));
}

function selectPreferredMentionCandidate(candidates = []) {
  for (const cand of candidates) {
    if (hasMentionTargetId(cand)) return cand;
  }
  for (const cand of candidates) {
    if (hasValidMentionTarget(cand)) return cand;
  }
  return null;
}

function mergeMentionTargetIntoMentions(explicitMentions = [], target = null) {
  const list = Array.isArray(explicitMentions) ? explicitMentions.filter((m) => m && typeof m === "object") : [];
  if (!target || typeof target !== "object") return list;
  const targetIsAll = Boolean(target.isAll || String(getReviewerId(target)).toLowerCase() === "all");
  const targetUid = targetIsAll ? "all" : getReviewerId(target);
  const targetName = firstNonEmpty(target.name, target.displayName, target.senderName)
    .replace(/^@+/, "")
    .toLowerCase();
  if (!targetIsAll && !targetUid && !targetName) return list;

  const exists = list.some((item) => {
    const itemIsAll = Boolean(item.isAll || String(getReviewerId(item)).toLowerCase() === "all");
    if (targetIsAll || itemIsAll) return targetIsAll && itemIsAll;
    const itemUid = getReviewerId(item);
    if (targetUid && itemUid) return targetUid === itemUid;
    if (!targetUid && targetName) {
      const itemName = firstNonEmpty(item.name, item.displayName, item.senderName).replace(/^@+/, "").toLowerCase();
      return Boolean(itemName && itemName === targetName);
    }
    return false;
  });
  if (exists) return list;

  if (targetUid && targetName) {
    const nameOnlyIdx = list.findIndex((item) => {
      const itemUid = getReviewerId(item);
      if (itemUid || item.isAll) return false;
      const itemName = firstNonEmpty(item.name, item.displayName, item.senderName).replace(/^@+/, "").toLowerCase();
      return Boolean(itemName && itemName === targetName);
    });
    if (nameOnlyIdx >= 0) {
      const next = list.slice();
      next[nameOnlyIdx] = { ...list[nameOnlyIdx], ...target };
      return next;
    }
  }

  return [target, ...list];
}

function normalizeInboundSender(raw, { fallbackSpec = null, resolveReviewerSpec = null, source = "", at = 0 } = {}) {
  const rawObj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  const fbObj = fallbackSpec && typeof fallbackSpec === "object" && !Array.isArray(fallbackSpec) ? fallbackSpec : null;

  const rawName = firstNonEmpty(rawObj?.name, rawObj?.senderName, rawObj?.displayName);
  let uid = getReviewerId(rawObj);
  let matchedSpec = null;
  if (!uid && rawName && typeof resolveReviewerSpec === "function") {
    try {
      const resolvedByName = resolveReviewerSpec(rawName);
      if (resolvedByName && typeof resolvedByName === "object") {
        const resolvedId = getReviewerId(resolvedByName);
        if (resolvedId) {
          uid = resolvedId;
          matchedSpec = resolvedByName;
        }
      }
    } catch {
      // Ignore resolver errors
    }
  }
  if (!uid && fbObj) {
    uid = getReviewerId(fbObj);
    if (uid) matchedSpec = fbObj;
  }
  if (uid && !matchedSpec && typeof resolveReviewerSpec === "function") {
    try {
      const resolved = resolveReviewerSpec(uid);
      if (resolved && typeof resolved === "object") matchedSpec = resolved;
    } catch {
      // Ignore resolver errors
    }
  }
  if (uid && !matchedSpec && fbObj && getReviewerId(fbObj) === uid) {
    matchedSpec = fbObj;
  }

  const specName = firstNonEmpty(matchedSpec?.name);
  const fbName = firstNonEmpty(fbObj?.name);
  const name = rawName || (specName && specName !== uid ? specName : "") || fbName || specName || "";

  if (!uid && !name) return null;

  const effectiveSource = firstNonEmpty(source, rawObj?.source);
  const rawAt = Number(at || rawObj?.at || 0);
  const effectiveAt = Number.isFinite(rawAt) && rawAt > 0 ? rawAt : 0;

  const out = {};
  copyCustomUserIdFields(out, fbObj && (!uid || getReviewerId(fbObj) === uid) ? fbObj : null);
  copyCustomUserIdFields(out, matchedSpec);
  copyCustomUserIdFields(out, rawObj);
  out.id = uid;
  out.uid = uid;
  out.userId = uid;
  out.name = name;
  out.source = effectiveSource;
  out.at = effectiveAt;
  return out;
}

export function parseGenericReviewInput(input = {}, pluginHost = null) {
  const src = typeof input === "string" ? { url: input } : input && typeof input === "object" ? input : {};
  const rawUrl = firstNonEmpty(src.mrUrl, src.prUrl, src.url);

  const parseUrlFallback = (urlStr) => {
    const out = { repoId: "", mrId: "", repoName: "", repoPath: "" };
    if (!urlStr) return out;
    try {
      const u = new URL(urlStr);
      out.mrId = firstNonEmpty(u.searchParams.get("mrId"), u.searchParams.get("id"));
      out.repoId = firstNonEmpty(u.searchParams.get("repoId"));
      const ghMatch = u.pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)/i);
      if (ghMatch) {
        out.repoPath = ghMatch[1];
        out.repoName = ghMatch[1].split("/").pop() || "";
        if (!out.mrId) out.mrId = ghMatch[2];
        if (!out.repoId) out.repoId = ghMatch[1];
      }
      const glMatch = u.pathname.match(/^\/(.+?)\/-\/merge_requests(?:\/(\d+))?/i);
      if (glMatch) {
        const decoded = decodeURIComponent(glMatch[1]).replace(/^\/+|\/+$/g, "");
        if (decoded.includes("/")) out.repoPath = decoded;
        out.repoName = decoded.split("/").filter(Boolean).pop() || decoded;
        if (!out.mrId && glMatch[2]) out.mrId = glMatch[2];
      }
      if (!out.mrId) {
        const pathMr = u.pathname.match(/(?:merge_requests|pull)\/(\d+)/i);
        if (pathMr?.[1]) out.mrId = pathMr[1];
      }
    } catch {
      const mId = urlStr.match(/mrId=(\d+)/i) || urlStr.match(/(?:!|#)(\d+)/);
      const rId = urlStr.match(/repoId=(\d+)/i);
      if (mId?.[1]) out.mrId = mId[1];
      if (rId?.[1]) out.repoId = rId[1];
    }
    return out;
  };

  const mergePluginParsed = (p, { fallbackUrl = "", platform = "" } = {}) => {
    let repoId = firstNonEmpty(src.repoId, p?.repoId, p?.projectPath);
    let mrId = firstNonEmpty(src.mrId, src.prNumber, src.number, p?.mrId, p?.prNumber, p?.number);
    const repoName = firstNonEmpty(src.repoName, src.repo, p?.repoName, p?.repo);
    const repoPath = firstNonEmpty(
      src.repoPath,
      src.pathWithNamespace,
      src.projectPath,
      p?.repoPath,
      p?.pathWithNamespace,
      p?.projectPath,
    ).replace(/^\/+|\/+$/g, "");
    const effectiveUrl = firstNonEmpty(rawUrl, fallbackUrl, p?.rawUrl, p?.url);
    if (effectiveUrl && (!repoId || !mrId)) {
      const fb = parseUrlFallback(effectiveUrl);
      if (!repoId) repoId = fb.repoId;
      if (!mrId) mrId = fb.mrId;
    }
    return {
      repoId,
      mrId,
      repoName,
      repoPath,
      rawUrl: effectiveUrl,
      platform,
    };
  };

  if (pluginHost) {
    const matched = rawUrl ? pluginHost.matchCodeReviewUrl?.(rawUrl) : null;
    if (matched?.parsed) {
      const p = matched.parsed;
      return mergePluginParsed(p, {
        fallbackUrl: matched.url,
        platform: firstNonEmpty(p.platform, matched.providerId),
      });
    }
    const primary = pluginHost.getPrimaryCodeReview?.();
    if (primary && typeof primary.parseInput === "function") {
      try {
        const sanitized = { ...src };
        if (rawUrl) {
          sanitized.url = rawUrl;
          sanitized.mrUrl = rawUrl;
        }
        for (const key of [
          "repoId",
          "mrId",
          "prNumber",
          "number",
          "repoName",
          "repo",
          "repoPath",
          "pathWithNamespace",
          "projectPath",
        ]) {
          if (typeof sanitized[key] === "string" && !sanitized[key].trim()) {
            delete sanitized[key];
          }
        }
        const p = primary.parseInput(sanitized);
        if (p && (p.mrId || p.number || p.repoId || p.repoName || p.repo)) {
          return mergePluginParsed(p, {
            platform: firstNonEmpty(p.platform, primary.id),
          });
        }
      } catch {
        // Fallback to generic parser
      }
    }
  }

  let repoId = firstNonEmpty(src.repoId);
  let mrId = firstNonEmpty(src.mrId, src.prNumber, src.number);
  let repoName = firstNonEmpty(src.repoName, src.repo);
  let repoPath = firstNonEmpty(src.repoPath, src.pathWithNamespace, src.projectPath).replace(/^\/+|\/+$/g, "");

  if (rawUrl) {
    const fb = parseUrlFallback(rawUrl);
    if (!mrId) mrId = fb.mrId;
    if (!repoId) repoId = fb.repoId;
    if (!repoPath) repoPath = fb.repoPath.replace(/^\/+|\/+$/g, "");
    if (!repoName) repoName = fb.repoName;
  }

  return { repoId, mrId, repoName, repoPath, rawUrl };
}

function buildCanonicalReviewUrl(meta = {}, pluginHost = null) {
  if (pluginHost) {
    const primary = pluginHost.getPrimaryCodeReview?.();
    if (primary && typeof primary.buildCanonicalUrl === "function") {
      try {
        const built = primary.buildCanonicalUrl(meta);
        if (built) return built;
      } catch {
        // Fallback below
      }
    }
  }
  return String(meta?.fallbackUrl || meta?.url || meta?.mrUrl || "").trim();
}

function buildDefaultPeerReviewRulesPrompt({ previewPolicyLine = "", hasExternalRoleRules = false } = {}) {
  const effectivePreviewPolicy =
    String(previewPolicyLine || "").trim() ||
    "严禁直接运行仓库默认的 `pnpm run dev` / `yarn dev`（会与全局域名冲突）；启动隔离预览服务时，必须监听独立空闲端口并通过 `bind_preview_port` 或 `start_preview_server` 绑定到本对话专属域名。";
  if (hasExternalRoleRules) {
    return [
      "【Workbench 只读评审工具与执行闭环】",
      "1. **隔离验证与预览**：需要实跑验证或预览时，请在 `state/worktrees/` 隔离 Worktree 中执行（" +
        effectivePreviewPolicy +
        "），并使用 `$WORKBENCH_BROWSER_CTL` 排查控制台/网络与截屏留证。",
      "2. **反偷懒与防幻觉红线**：通读全量 diff、相关调用方与评论分页，严禁只看局部敷衍 LGTM 或编造行号/事实/命令输出；问题须附真实路径与触发证据，如实区分静态审查与实跑验证，明列已验证事实、推断与未验证缺口。",
      "3. **只读安全红线**：允许在隔离 Worktree 内只读排查与跑验证；严禁修改主仓库工作区，严禁提交/推送代码或代为合并/关闭他人 PR/MR。",
    ].join("\n");
  }
  return [
    "【独立只读代码评审协议（通用 PR/MR 审查）】",
    "1. **前置快检与基线冻结**：核对 PR/MR 状态（开启、非草稿、无冲突）、作者回避（严禁评审或核准本人提交）、通读完整变更文件、相关调用方与所有评论分页；使用只读 `git fetch` 与 `git merge-tree` 冻结基线与合入树 SHA。严禁只看局部敷衍 LGTM 或编造行号/路径/事实。",
    "2. **三档严重程度定级**：",
    "   - 阻塞：仅限正常路径可达的实质逻辑错误、安全漏洞/不可逆丢数或破坏既有契约；每条须附真实路径与触发证据、反例、正常对照、最小修复与关闭条件。",
    "   - 待裁决风险：低概率高后果或架构取舍分歧，说明权衡不硬升阻塞。",
    "   - 非阻塞：可读性/精简建议或描述修正，不阻断通过。",
    "3. **分层验证与诚实缺口**：常规逻辑通过全量 diff 与调用方静态核对；高风险并发/鉴权/中间件/构建/UI 改动应在独立隔离 Worktree 中跑定向单测或预览 E2E（" +
      effectivePreviewPolicy +
      "）。如实区分静态审查与实跑验证，严禁将未跑验证冒充已通过，结论须明列「已验证事实」「推断」与「未验证缺口」。",
    "4. **只读安全红线**：允许在隔离 Worktree 内只读排查与跑验证；严禁修改主仓库工作区，严禁提交/推送代码或代为合并/关闭他人 PR/MR。",
  ].join("\n");
}

const LINKED_HEX_12_RE = /^[a-f0-9]{12}$/;
const LINKED_ASCII_USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isLinkedAsciiUsername(raw) {
  const s = String(raw ?? "").replace(/^@+/, "").trim();
  if (!s || /^\d+$/.test(s)) return false;
  return LINKED_ASCII_USERNAME_RE.test(s);
}

function normalizeLinkedQuestionId(raw) {
  return String(raw ?? "").trim().replace(/^#/, "").toLowerCase();
}

function mergeLinkedSources(...sources) {
  let merged = null;
  for (const src of sources) {
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    if (!merged) merged = {};
    for (const [k, v] of Object.entries(src)) {
      if (v === undefined || v === null) continue;
      if (typeof v === "string" && v.trim() === "") continue;
      if (k === "loopCount" && v === 0 && Number(merged[k]) > 0) continue;
      merged[k] = v;
    }
  }
  return merged && Object.keys(merged).length > 0 ? merged : null;
}

function extractReplyableLinkedQuestionId(source) {
  if (!source || typeof source !== "object") return "";
  const direction = String(source.direction || "").trim().toLowerCase();
  if (direction === "answer") return "";
  const qid = normalizeLinkedQuestionId(source.questionId);
  if (!qid) return "";
  if (source.kind === "bot" && direction === "ask") return qid;
  if (LINKED_HEX_12_RE.test(qid)) return qid;
  return "";
}

function normalizeLinkedSession(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const sessionId = String(raw.sessionId || "").trim();
  if (!sessionId && !raw.sessionTitle && !raw.channel) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "boolean") {
      out[k] = v;
    } else if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed || k === "sessionId" || k === "sessionTitle") {
        out[k] = trimmed;
      }
    }
  }
  out.sessionId = sessionId;
  out.sessionTitle = String(raw.sessionTitle || "").trim();
  out.chatType = String(raw.chatType || "").trim();
  out.originAuditId = String(raw.originAuditId || "").trim();
  out.autoReplyOnComplete = Boolean(raw.autoReplyOnComplete);
  out.lastSenderId = String(raw.lastSenderId || "").trim();
  out.lastSenderName = String(raw.lastSenderName || "").trim();
  out.lastSenderType = String(raw.lastSenderType || "").trim();
  out.lastMsgId = String(raw.lastMsgId || "").trim();
  if (raw.channel) out.channel = String(raw.channel).trim();
  return out;
}

function extractPersistedLinkedSession(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.linkedSession && typeof obj.linkedSession === "object") {
    return normalizeLinkedSession(obj.linkedSession);
  }
  if (obj.linkedExternalSession && typeof obj.linkedExternalSession === "object") {
    return normalizeLinkedSession(obj.linkedExternalSession);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (/^linked[A-Z]/.test(k) && v && typeof v === "object" && !Array.isArray(v)) {
      return normalizeLinkedSession(v);
    }
  }
  return null;
}

function resolveAutomationNotifySessionId(task) {
  if (!task || typeof task !== "object") return "";
  const direct = String(task.sendToExternalSessionId || task.sendToSessionId || "").trim();
  if (direct) return direct;
  for (const [k, v] of Object.entries(task)) {
    if (/^sendTo.+SessionId$/i.test(k) && typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return "";
}

const MODULE_CODE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_CHAT_TIMELINE = 300;
const MAX_PENDING_QUESTIONS = 12;
const MAX_QUESTION_HISTORY = 40;
const ASK_USER_QUESTION_ACTION_TYPES = new Set(["ask_user_question", "askUserQuestion", "ask_question"]);
const AUTO_REFLOW_SUPPRESS_ACTION_TYPES = new Set([
  "handoff",
  "allocate_roles",
  "mr_control",
  "ask_user_question",
  "askUserQuestion",
  "ask_question",
  "browser_watch",
  "lookup_chat",
  "search_memory",
  "read_memory",
]);

function isAutoReflowSuppressAction(r) {
  if (!r || typeof r !== "object") return false;
  const actType = String(r.type || "").trim();
  if (actType === "lookup_chat" || actType === "search_memory" || actType === "read_memory") {
    return r.continuationEnqueued === true || (r.continuationEnqueued === undefined && r.ok === true);
  }
  if (actType === "invite_role") {
    return r.ok === true && r.enqueued === true;
  }
  return r.ok === true && AUTO_REFLOW_SUPPRESS_ACTION_TYPES.has(actType);
}
// "0s" matches `agy --print-timeout` default ("0 waits until the turn completes") so long coding/research turns
// are never prematurely cut off with an empty result at 10 minutes; stalled turns are guarded by idleTimeoutMs.
const DEFAULT_PRINT_TIMEOUT = "0s";
const DEFAULT_TURN_TIMEOUT_MS = 0;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_DYNAMIC_SCALING_ENABLED = true;
const DEFAULT_MAX_DEV_INSTANCES = 4;
const DEFAULT_MAX_QA_INSTANCES = 3;
const DEFAULT_MAX_TOTAL_DYNAMIC_MEMBERS = 8;
const DEFAULT_AUTO_RESUME_ON_STARTUP = true;
const DEFAULT_RECOVERY_STARTUP_DELAY_MS = 1500;
const DEFAULT_MAX_AUTO_RESUME_ATTEMPTS = 2;
const DEFAULT_RECOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_AUTO_COMPACT_ENABLED = true;
const DEFAULT_AUTO_COMPACT_THRESHOLD_PCT = 85;
const DEFAULT_AUTO_COMPACT_COOLDOWN_MS = 60_000;
const MIN_AUTO_COMPACT_THRESHOLD_PCT = 50;
const MAX_AUTO_COMPACT_THRESHOLD_PCT = 98;
const MAX_AUTO_COMPACT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const AUTO_COMPACT_CONTEXT_SANITY_MULTIPLIER = 1.5;
const CHECKPOINT_PROGRESS_PERSIST_MS = 4000;
const CHECKPOINT_WORKLOG_TAIL_LIMIT = 10;
const VALID_CHECKPOINT_STATUSES = new Set(["live", "pending", "resuming", "paused", "failed"]);

const VALID_EFFORTS = new Set(["", ...VALID_EFFORT_LEVELS]);
const VALID_MODES = new Set(["auto", "plan", "accept-edits"]);
const PROTECTED_ENV_KEYS = new Set([
  "PATH",
  "WORKBENCH_ADMIN_PORT",
  "WORKBENCH_BRIDGE_URL",
  "WORKBENCH_CHAT_ID",
  "WORKBENCH_MEMBER_ID",
  "WORKBENCH_PREVIEW_DOMAIN",
  "WORKBENCH_BROWSER_CTL",
  "WORKBENCH_LOCKED_USE_CTL",
]);
const PROTECTED_ENV_SUFFIX_RE =
  /_(BRIDGE_URL|BRIDGE_ENV|BRIDGE_DATA_DIR|BRIDGE_CODE_DIR|ADMIN_PORT|CHAT_ID|MEMBER_ID|PREVIEW_DOMAIN|BROWSER_CTL|LOCKED_USE_CTL)$/i;
const PERM_GUARD_BOUND_SYMBOL = Symbol("workbenchCollabPermGuardBound");

function normalizeProviderId(raw, fallback = DEFAULT_PROVIDER_ID) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return fallback;
  return clean;
}

function isProtectedEnvKey(key) {
  const k = String(key || "").trim();
  if (!k) return true;
  const upper = k.toUpperCase();
  if (PROTECTED_ENV_KEYS.has(upper)) return true;
  if (upper.startsWith("WORKBENCH_")) return true;
  if (PROTECTED_ENV_SUFFIX_RE.test(upper)) return true;
  return false;
}

function hasGitDirInAncestors(dirPath) {
  const clean = String(dirPath || "").trim();
  if (!clean) return false;
  let cur = path.resolve(clean);
  try {
    if (!fs.existsSync(cur)) return false;
  } catch {
    return false;
  }
  for (let depth = 0; depth < 32; depth++) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

export function normalizeUsageSnapshot(raw, fallbackModel = "", fallbackContextWindowMax = 0) {
  if (!raw || typeof raw !== "object") return null;
  const toUInt = (v) => Math.max(0, Math.round(Number(v || 0)) || 0);
  const fallbackCtx = toUInt(fallbackContextWindowMax);
  const rawReliable = raw.contextUsageReliable !== undefined ? raw.contextUsageReliable : raw.context_usage_reliable;
  const hasCanonical = raw.inputTokens !== undefined || raw.outputTokens !== undefined || raw.totalTokens !== undefined || raw.contextTokens !== undefined || raw.cachedTokens !== undefined;
  const rawStep = raw.stepUsage && typeof raw.stepUsage === "object" ? raw.stepUsage : null;
  const rawCached = toUInt(raw.cachedTokens);
  const rawCacheWrite = toUInt(raw.cacheWriteTokens ?? raw.cache_creation_tokens);
  const rawThinking = toUInt(raw.thinkingTokens ?? raw.reasoningTokens);
  const base = hasCanonical
    ? {
        inputTokens: toUInt(raw.inputTokens), outputTokens: toUInt(raw.outputTokens), cachedTokens: rawCached,
        cacheWriteTokens: rawCacheWrite,
        cacheReadTokens: raw.cacheReadTokens !== undefined && raw.cacheReadTokens !== null ? toUInt(raw.cacheReadTokens) : Math.max(0, rawCached - rawCacheWrite),
        thinkingTokens: rawThinking, reasoningTokens: toUInt(raw.reasoningTokens ?? rawThinking),
        totalTokens: toUInt(raw.totalTokens), contextTokens: toUInt(raw.contextTokens),
        contextWindowMax: toUInt(raw.contextWindowMax), durationMs: toUInt(raw.durationMs),
        model: String(raw.model || fallbackModel || "").trim(), contextUsageReliable: rawReliable !== false,
        resultIsCumulative: Boolean(raw.resultIsCumulative),
        ...(rawStep ? { stepUsage: { inputTokens: toUInt(rawStep.inputTokens), outputTokens: toUInt(rawStep.outputTokens), reasoningTokens: toUInt(rawStep.reasoningTokens ?? rawStep.thinkingTokens), cacheWriteTokens: toUInt(rawStep.cacheWriteTokens), cacheReadTokens: toUInt(rawStep.cacheReadTokens) } } : {}),
      }
    : extractTurnUsage(raw, [], fallbackModel, fallbackCtx > 0 ? { contextWindowMax: fallbackCtx } : null);
  if (!base) return null;
  const totalTokens = base.totalTokens > 0 ? base.totalTokens : base.inputTokens + base.outputTokens + base.thinkingTokens;
  let contextUsageReliable = rawReliable !== undefined ? rawReliable !== false : base.contextUsageReliable !== false;
  // Never backfill contextTokens from cumulative inputTokens/totalTokens when contextUsageReliable === false
  const contextTokens = contextUsageReliable ? (base.contextTokens > 0 ? base.contextTokens : base.inputTokens || totalTokens) : base.contextTokens;
  const contextWindowMax = base.contextWindowMax > 0 ? base.contextWindowMax : fallbackCtx > 0 ? fallbackCtx : resolveContextWindowMax(base.model || fallbackModel);
  if (contextWindowMax > 0 && contextTokens > contextWindowMax * AUTO_COMPACT_CONTEXT_SANITY_MULTIPLIER) contextUsageReliable = false;
  const explicitPct = raw.contextUsagePct !== undefined && Number.isFinite(Number(raw.contextUsagePct)) ? Number(raw.contextUsagePct) : base.contextUsagePct !== undefined && Number.isFinite(Number(base.contextUsagePct)) ? Number(base.contextUsagePct) : null;
  const rawPct = contextTokens <= 0 ? 0 : explicitPct !== null ? explicitPct : contextWindowMax > 0 ? (contextTokens / contextWindowMax) * 100 : 0;
  const contextUsagePct = Math.min(100, Math.max(0, Math.round(rawPct * 10) / 10));
  const outCacheWrite = toUInt(base.cacheWriteTokens);
  const outCacheRead = base.cacheReadTokens !== undefined && base.cacheReadTokens !== null ? toUInt(base.cacheReadTokens) : Math.max(0, toUInt(base.cachedTokens) - outCacheWrite);
  return {
    inputTokens: base.inputTokens, outputTokens: base.outputTokens, cachedTokens: base.cachedTokens,
    cacheReadTokens: outCacheRead, cacheWriteTokens: outCacheWrite,
    thinkingTokens: base.thinkingTokens, reasoningTokens: toUInt(base.reasoningTokens ?? base.thinkingTokens),
    totalTokens, contextTokens, contextWindowMax, contextUsagePct, contextUsageReliable, durationMs: base.durationMs,
    ...(base.resultIsCumulative ? { resultIsCumulative: true } : {}),
    ...(base.stepUsage ? { stepUsage: base.stepUsage } : {}),
    ...(base.model ? { model: base.model } : {}),
  };
}

export function accumulateMemberUsage(prev, turnUsage, fallbackContextWindowMax = 0) {
  if (!turnUsage) return prev || null;
  const p = prev && typeof prev === "object" ? prev : null;
  const fallbackCtx = Math.max(0, Math.round(Number(fallbackContextWindowMax || 0)) || 0);
  const inputTokens = (Number(p?.inputTokens) || 0) + (Number(turnUsage.inputTokens) || 0);
  const outputTokens = (Number(p?.outputTokens) || 0) + (Number(turnUsage.outputTokens) || 0);
  const cachedTokens = (Number(p?.cachedTokens) || 0) + (Number(turnUsage.cachedTokens) || 0);
  const thinkingTokens = (Number(p?.thinkingTokens) || 0) + (Number(turnUsage.thinkingTokens) || 0);
  const totalTokens = (Number(p?.totalTokens) || 0) + (Number(turnUsage.totalTokens) || 0);
  const durationMs = (Number(p?.durationMs) || 0) + (Number(turnUsage.durationMs) || 0);
  const turns = (Number(p?.turns) || 0) + 1;
  const model = turnUsage.model || p?.model || "";
  const hasTurnContext = Number(turnUsage.contextTokens || 0) > 0;
  const hasPrevContext = Number(p?.contextTokens || 0) > 0;
  const turnReliable = turnUsage.contextUsageReliable !== false;
  const contextTokens = hasTurnContext ? Number(turnUsage.contextTokens) : Number(p?.contextTokens || 0);
  const contextWindowMax =
    turnUsage.contextWindowMax > 0
      ? turnUsage.contextWindowMax
      : Number(p?.contextWindowMax || 0) ||
        (fallbackCtx > 0 ? fallbackCtx : resolveContextWindowMax(model));
  const rawPct = contextWindowMax > 0 && contextTokens > 0 ? (contextTokens / contextWindowMax) * 100 : 0;
  const contextUsagePct = Math.min(100, Math.max(0, Math.round(rawPct * 10) / 10));
  let contextUsageReliable;
  if (hasTurnContext) {
    contextUsageReliable = turnReliable;
  } else if (hasPrevContext) {
    contextUsageReliable = turnReliable && p?.contextUsageReliable !== false;
  } else {
    contextUsageReliable = turnReliable;
  }
  if (contextWindowMax > 0 && contextTokens > contextWindowMax * AUTO_COMPACT_CONTEXT_SANITY_MULTIPLIER) {
    contextUsageReliable = false;
  }
  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    thinkingTokens,
    totalTokens,
    contextTokens,
    contextWindowMax,
    contextUsagePct,
    contextUsageReliable,
    durationMs,
    turns,
    ...(model ? { model } : {}),
  };
}

function stripMarkdownForPlainText(md = "") {
  return String(md || "")
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?|\n?```$/g, ""))
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function planStepsEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.title !== b[i]?.title || a[i]?.status !== b[i]?.status) return false;
  }
  return true;
}

function pruneWorkLogFullOutputInPlace(workLog) {
  if (!Array.isArray(workLog) || workLog.length === 0) return false;
  let pruned = false;
  for (let i = 0; i < workLog.length; i++) {
    const w = workLog[i];
    if (w && typeof w === "object" && w.fullOutput) {
      w.fullOutput = "";
      pruned = true;
    }
  }
  return pruned;
}

function stripTimelineFullOutputForApi(timeline) {
  if (!Array.isArray(timeline) || timeline.length === 0) return timeline || [];
  let clonedTimeline = null;
  for (let i = 0; i < timeline.length; i++) {
    const msg = timeline[i];
    const wl = msg?.workLog;
    if (!Array.isArray(wl) || wl.length === 0) continue;
    let hasFullOutput = false;
    for (let j = 0; j < wl.length; j++) {
      if (wl[j]?.fullOutput) {
        hasFullOutput = true;
        break;
      }
    }
    if (!hasFullOutput) continue;
    if (!clonedTimeline) clonedTimeline = timeline.slice();
    const cleanedWl = wl.map((w) => (w && w.fullOutput ? { ...w, fullOutput: "" } : w));
    clonedTimeline[i] = { ...msg, workLog: cleanedWl };
  }
  return clonedTimeline || timeline;
}

function extractShortMrMergeReason(mr, reasonText = "") {
  let text = String(reasonText || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/[。.!！;；,，:：\s]+$/g, "")
    .trim();
  if (!text) return "";
  const wrappedFull = text.startsWith("（") && text.endsWith("）") && !/[（）]/.test(text.slice(1, -1));
  const wrappedHalf = text.startsWith("(") && text.endsWith(")") && !/[()]/.test(text.slice(1, -1));
  if (wrappedFull || wrappedHalf) {
    text = text
      .slice(1, -1)
      .trim()
      .replace(/[。.!！;；,，:：\s]+$/g, "")
      .trim();
  }
  if (!text || text === "已完成" || text.length > 24) return "";
  const mrId = mr?.mrId != null && mr?.mrId !== "" ? String(mr.mrId).trim() : "";
  if (mrId && text.includes(`!${mrId}`)) return "";
  if (/已合[入并]|已完成合并|成功合[入并]/.test(text)) return "";
  const repo = String(mr?.repoName || "").trim();
  if (repo && repo.length > 2 && text.includes(repo)) return "";
  const targetBranch = String(mr?.targetBranch || "").trim();
  if (targetBranch && text.includes(targetBranch)) return "";
  return text;
}

export function formatMrMergedSystemText(mr, { reasonText = "", cleaned = false } = {}) {
  const repo = String(mr?.repoName || "").trim();
  const mrId = mr?.mrId != null && mr?.mrId !== "" ? `!${String(mr.mrId).trim()}` : "";
  const targetBranch = String(mr?.targetBranch || "").trim();
  const base = [repo, mrId, "已合入", targetBranch].filter(Boolean).join(" ");
  const shortReason = extractShortMrMergeReason(mr, reasonText);
  const parts = [base];
  if (shortReason) parts.push(shortReason);
  if (cleaned) parts.push("已清理 worktree");
  return parts.join(" · ");
}

export function normalizeCollabRecoveryConfig(raw = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    autoResumeOnStartup:
      src.autoResumeOnStartup !== undefined && src.autoResumeOnStartup !== null
        ? Boolean(src.autoResumeOnStartup)
        : DEFAULT_AUTO_RESUME_ON_STARTUP,
    recoveryStartupDelayMs:
      src.recoveryStartupDelayMs !== undefined && src.recoveryStartupDelayMs !== null && src.recoveryStartupDelayMs !== ""
        ? clampInt(src.recoveryStartupDelayMs, 0, 60_000, DEFAULT_RECOVERY_STARTUP_DELAY_MS)
        : DEFAULT_RECOVERY_STARTUP_DELAY_MS,
    maxAutoResumeAttempts:
      src.maxAutoResumeAttempts !== undefined && src.maxAutoResumeAttempts !== null && src.maxAutoResumeAttempts !== ""
        ? clampInt(src.maxAutoResumeAttempts, 0, 10, DEFAULT_MAX_AUTO_RESUME_ATTEMPTS)
        : DEFAULT_MAX_AUTO_RESUME_ATTEMPTS,
    recoveryMaxAgeMs:
      src.recoveryMaxAgeMs !== undefined && src.recoveryMaxAgeMs !== null && src.recoveryMaxAgeMs !== ""
        ? clampInt(src.recoveryMaxAgeMs, 0, 30 * 24 * 60 * 60 * 1000, DEFAULT_RECOVERY_MAX_AGE_MS)
        : DEFAULT_RECOVERY_MAX_AGE_MS,
  };
}

export function normalizeCollabAutoCompactConfig(raw = {}, fallback = null) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const fb = fallback && typeof fallback === "object" && !Array.isArray(fallback) ? fallback : {};
  const fbEnabled =
    fb.enabled !== undefined && fb.enabled !== null ? Boolean(fb.enabled) : DEFAULT_AUTO_COMPACT_ENABLED;
  const fbThreshold = clampInt(
    fb.thresholdPct,
    MIN_AUTO_COMPACT_THRESHOLD_PCT,
    MAX_AUTO_COMPACT_THRESHOLD_PCT,
    DEFAULT_AUTO_COMPACT_THRESHOLD_PCT,
  );
  const fbCooldown = clampInt(
    fb.cooldownMs,
    0,
    MAX_AUTO_COMPACT_COOLDOWN_MS,
    DEFAULT_AUTO_COMPACT_COOLDOWN_MS,
  );
  return {
    enabled:
      src.enabled !== undefined && src.enabled !== null
        ? Boolean(src.enabled)
        : fbEnabled,
    thresholdPct:
      src.thresholdPct !== undefined && src.thresholdPct !== null && src.thresholdPct !== ""
        ? clampInt(
            src.thresholdPct,
            MIN_AUTO_COMPACT_THRESHOLD_PCT,
            MAX_AUTO_COMPACT_THRESHOLD_PCT,
            fbThreshold,
          )
        : fbThreshold,
    cooldownMs:
      src.cooldownMs !== undefined && src.cooldownMs !== null && src.cooldownMs !== ""
        ? clampInt(src.cooldownMs, 0, MAX_AUTO_COMPACT_COOLDOWN_MS, fbCooldown)
        : fbCooldown,
  };
}

function serializeWorkLogTailForCheckpoint(workLog = []) {
  if (!Array.isArray(workLog) || workLog.length === 0) return [];
  return workLog.slice(-CHECKPOINT_WORKLOG_TAIL_LIMIT).map((w) => {
    const out = {
      id: String(w?.id || ""),
      kind: String(w?.kind || "tool"),
      toolName: String(w?.toolName || ""),
      label: String(w?.label || "").slice(0, 160),
      detail: String(w?.detail || "").slice(0, 220),
      target: String(w?.target || "").slice(0, 200),
      state: String(w?.state || ""),
      stepIndex: Number(w?.stepIndex || 0),
    };
    if (typeof w?.exitCode === "number") out.exitCode = w.exitCode;
    if (Number(w?.durationMs || 0) > 0) out.durationMs = Number(w.durationMs);
    if (w?.text) out.text = String(w.text).replace(/\s+/g, " ").trim().slice(0, 240);
    return out;
  });
}

function buildWorkLogSummaryForCheckpoint(workLog = []) {
  if (!Array.isArray(workLog) || workLog.length === 0) return "";
  const toolEntries = workLog.filter((w) => w && w.kind !== "thinking");
  const chosen = (toolEntries.length > 0 ? toolEntries : workLog).slice(-8);
  const lines = [];
  for (let i = 0; i < chosen.length; i++) {
    const w = chosen[i];
    const st = String(w.state || "done");
    const name = String(w.toolName || w.label || w.kind || "step").trim();
    const detail = String(w.detail || w.target || w.text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    const line = detail ? `${i + 1}. [${st}] ${name}: ${detail}` : `${i + 1}. [${st}] ${name}`;
    lines.push(line);
  }
  return lines.join("\n").slice(0, 1200);
}

const CORRUPTED_RESUME_ERROR_RE =
  /(?:conversation|session|thread)\s*(?:id\s*)?(?:not\s+found|does\s+not\s+exist|missing|expired|invalid|corrupt(?:ed)?|unknown|gone|deleted)|(?:invalid|unknown|corrupt(?:ed)?|expired|missing|stale)\s+(?:conversation|session|thread)|failed\s+to\s+resume|cannot\s+resume|unable\s+to\s+resume|resume\s+failed|no\s+such\s+(?:conversation|session|thread)/i;

const TRANSIENT_UPSTREAM_ERROR_RE =
  /(?:(?:http|status|code|error)\s*[:=\s(]*|\()\b(?:429|502|503|504)\b|\b(?:429|502|503|504)\s*(?:[:)\]]|too\s+many|bad\s+gateway|service\s+(?:temporarily\s+)?unavailable|gateway\s+timeout)|service\s+temporarily\s+unavailable|temporarily\s+unavailable|stream\s+disconnected|rate\s*limit(?:ed)?|too\s+many\s+requests|overloaded|bad\s+gateway|gateway\s+timeout|econnreset|etimedout|econnrefused|epipe|enetunreach|ehostunreach|socket\s+hang\s+up|network\s+error|you\s+can\s+retry/i;

export function isTransientUpstreamError(error) {
  if (!error) return false;
  const msg = String(error.message || error);
  if (CORRUPTED_RESUME_ERROR_RE.test(msg)) return false;
  if (error.timedOut) return true;
  return TRANSIENT_UPSTREAM_ERROR_RE.test(msg);
}

function isRetryableFailedMemberMessage(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.kind !== "member" || msg.level !== "error") return false;
  const sub = String(msg.subtitle || "").trim();
  if (sub === "执行失败") return true;
  if (msg.meta?.retry && typeof msg.meta.retry === "object") return true;
  if (msg.meta?.verification?.status === "failed") return true;
  return !sub;
}

function serializeQueuedJobForCheckpoint(job) {
  if (!job || typeof job !== "object") return null;
  const triggerPrompt = resolveCheckpointTriggerPrompt(job);
  const attachments = resolveJobAttachments(null, job, { normalizeAttachments });
  const delivery = job.delivery === "steer" ? "steer" : job.delivery === "queue" ? "queue" : "";
  const deferredOwnerEntry = serializeDeferredOwnerEntry(job);
  return {
    id: String(job.id || "").trim(),
    triggerPrompt,
    fromLabel: String(job.fromLabel || "我"),
    ownerEntryId: String(job.ownerEntryId || ""),
    ...(attachments.length ? { attachments } : {}),
    replyToForAnswer: job.replyToForAnswer && typeof job.replyToForAnswer === "object" ? { ...job.replyToForAnswer } : null,
    isAutoHandoff: Boolean(job.isAutoHandoff),
    isVerificationEscalation: Boolean(job.isVerificationEscalation),
    modeOverride: String(job.modeOverride || ""),
    mrContext: job.mrContext && typeof job.mrContext === "object" ? { ...job.mrContext } : null,
    batchId: job.batchId || null,
    batchTaskId: String(job.batchTaskId || ""),
    batchTaskSummary: normalizeCurrentTask(job.batchTaskSummary),
    queuedAt: Number(job.queuedAt || Date.now()),
    snippet: buildJobSnippet(job, attachments),
    ...(delivery ? { delivery } : {}),
    ...(deferredOwnerEntry ? { deferredOwnerEntry } : {}),
  };
}

function cloneActiveBatchForCheckpoint(batch) {
  if (!batch || typeof batch !== "object" || !Array.isArray(batch.tasks)) return null;
  return {
    id: String(batch.id || ""),
    title: String(batch.title || "并行协作分工"),
    reason: String(batch.reason || ""),
    status: String(batch.status || "running"),
    createdBy: String(batch.createdBy || ""),
    createdAt: Number(batch.createdAt || 0),
    completedAt: Number(batch.completedAt || 0),
    notifyOnAllDone: Boolean(batch.notifyOnAllDone),
    ...(batch.notifyOnAllDoneExplicit ? { notifyOnAllDoneExplicit: true } : {}),
    ...(batch.autoDispatchBatch ? { autoDispatchBatch: true } : {}),
    ...(batch.autoReflowDeferred ? { autoReflowDeferred: true } : {}),
    tasks: batch.tasks.map((t) => ({
      taskId: String(t.taskId || ""),
      memberId: String(t.memberId || ""),
      memberLabel: String(t.memberLabel || ""),
      role: String(t.role || "dev"),
      specialty: normalizeSpecialty(t.specialty),
      ownedPaths: normalizeOwnedPaths(t.ownedPaths),
      taskSummary: normalizeCurrentTask(t.taskSummary),
      mode: String(t.mode || "reused"),
      status: String(t.status || "running"),
      startedAt: Number(t.startedAt || 0),
      finishedAt: Number(t.finishedAt || 0),
      resultSnippet: String(t.resultSnippet || ""),
      ...(t.tier ? { tier: String(t.tier) } : {}),
      ...(t.deferredReflow ? { deferredReflow: true } : {}),
      ...(t.handedOffToWorker ? { handedOffToWorker: true } : {}),
    })),
  };
}

function normalizeCheckpointInFlightItem(memberId, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const triggerPrompt = String(raw.triggerPrompt || "");
  const attachments = normalizeAttachments(raw.attachments);
  return {
    memberId: String(raw.memberId || memberId || ""),
    memberLabel: String(raw.memberLabel || ""),
    role: String(raw.role || "custom"),
    triggerPrompt,
    fromLabel: String(raw.fromLabel || "我"),
    ownerEntryId: String(raw.ownerEntryId || ""),
    ...(attachments.length ? { attachments } : {}),
    replyToForAnswer: raw.replyToForAnswer && typeof raw.replyToForAnswer === "object" ? { ...raw.replyToForAnswer } : null,
    isAutoHandoff: Boolean(raw.isAutoHandoff),
    isVerificationEscalation: Boolean(raw.isVerificationEscalation),
    modeOverride: String(raw.modeOverride || ""),
    mrContext: raw.mrContext && typeof raw.mrContext === "object" ? { ...raw.mrContext } : null,
    batchId: raw.batchId || null,
    batchTaskId: String(raw.batchTaskId || ""),
    batchTaskSummary: normalizeCurrentTask(raw.batchTaskSummary),
    conversationId: String(raw.conversationId || "").trim(),
    startedAt: Number(raw.startedAt || 0),
    lastActivity: String(raw.lastActivity || "").slice(0, 240),
    planSteps: normalizePlanSteps(raw.planSteps),
    workLogSummary: String(raw.workLogSummary || "").slice(0, 1200),
    workLogTail: serializeWorkLogTailForCheckpoint(raw.workLogTail),
    verifyAttempts: Math.max(0, Number(raw.verifyAttempts || 0)),
    resumeAttempts: Math.max(0, Number(raw.resumeAttempts || 0)),
    interruptedAt: Number(raw.interruptedAt || 0),
    interruptedReason: String(raw.interruptedReason || "").slice(0, 240),
  };
}

function normalizeCheckpoint(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const inFlight = {};
  if (raw.inFlight && typeof raw.inFlight === "object" && !Array.isArray(raw.inFlight)) {
    for (const [mid, item] of Object.entries(raw.inFlight)) {
      if (!mid) continue;
      const norm = normalizeCheckpointInFlightItem(mid, item);
      if (norm) inFlight[mid] = norm;
    }
  }
  const queues = {};
  if (raw.queues && typeof raw.queues === "object" && !Array.isArray(raw.queues)) {
    for (const [mid, list] of Object.entries(raw.queues)) {
      if (!mid || !Array.isArray(list)) continue;
      const normList = list.map(serializeQueuedJobForCheckpoint).filter(Boolean);
      if (normList.length > 0) queues[mid] = normList;
    }
  }
  const rawStatus = String(raw.status || "live");
  const status = VALID_CHECKPOINT_STATUSES.has(rawStatus) ? rawStatus : "pending";
  const lastRecovery =
    raw.lastRecovery && typeof raw.lastRecovery === "object" && !Array.isArray(raw.lastRecovery)
      ? {
          status: String(raw.lastRecovery.status || ""),
          at: Number(raw.lastRecovery.at || 0),
          resumedCount: Number(raw.lastRecovery.resumedCount || 0),
          reason: String(raw.lastRecovery.reason || ""),
          pauseReason: String(raw.lastRecovery.pauseReason || ""),
          error: String(raw.lastRecovery.error || ""),
        }
      : null;
  return {
    version: Number(raw.version || 1),
    status,
    reason: String(raw.reason || "").slice(0, 240),
    pauseReason: String(raw.pauseReason || "").slice(0, 240),
    interruptedAt: Number(raw.interruptedAt || 0),
    updatedAt: Number(raw.updatedAt || 0),
    resumedAt: Number(raw.resumedAt || 0),
    attempts: Math.max(0, Number(raw.attempts || 0)),
    inFlight,
    queues,
    activeBatch: cloneActiveBatchForCheckpoint(raw.activeBatch),
    activeBatches: Array.isArray(raw.activeBatches)
      ? raw.activeBatches.map((b) => cloneActiveBatchForCheckpoint(b)).filter((b) => b && b.id)
      : [],
    resumingMemberIds: Array.isArray(raw.resumingMemberIds)
      ? [...new Set(raw.resumingMemberIds.map((x) => String(x || "").trim()).filter(Boolean))]
      : [],
    lastRecovery,
  };
}

function hasCheckpointWork(cp) {
  if (!cp || typeof cp !== "object") return false;
  if (cp.inFlight && Object.keys(cp.inFlight).length > 0) return true;
  if (cp.queues && Object.values(cp.queues).some((q) => Array.isArray(q) && q.length > 0)) return true;
  return false;
}

function countCheckpointQueued(cp) {
  if (!cp?.queues || typeof cp.queues !== "object") return 0;
  let total = 0;
  for (const q of Object.values(cp.queues)) {
    if (Array.isArray(q)) total += q.length;
  }
  return total;
}

function normalizeSpecialty(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function normalizeOwnedPaths(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    list = raw.split(/[\n,，;；]+/);
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item ?? "").trim().slice(0, 200);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

function normalizeCurrentTask(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function sanitizeMemberLabel(raw, { preserveBang = false } = {}) {
  const str = String(raw ?? "").trim();
  if (!str) return "";
  const forbiddenRe = preserveBang
    ? /[\s()（）[\]【】,，。：:、?！？;]+/g
    : /[\s()（）[\]【】,，。：:、!?！？;]+/g;
  return str
    .replace(forbiddenRe, "·")
    .replace(/·{2,}/g, "·")
    .replace(/^[·-]+|[·-]+$/g, "")
    .slice(0, 28);
}

function buildSpecialtyLabelSegment(specialty) {
  const clean = normalizeSpecialty(specialty);
  if (!clean) return "";
  const primary = clean.split(/[、,/\\|；;，,。:：]+/)[0] || clean;
  return primary
    .replace(/[\s()（）[\]【】!?！？·]+/g, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 10);
}

function normalizeScalingOverride(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const enabledRaw = raw.enabled !== undefined ? raw.enabled : raw.dynamicScalingEnabled;
  if (enabledRaw !== undefined) out.enabled = Boolean(enabledRaw);
  const maxDevRaw = raw.maxDev !== undefined ? raw.maxDev : raw.maxDevInstances;
  if (maxDevRaw !== undefined && maxDevRaw !== null && maxDevRaw !== "") {
    out.maxDev = clampInt(maxDevRaw, 1, 8, DEFAULT_MAX_DEV_INSTANCES);
  }
  const maxQaRaw = raw.maxQa !== undefined ? raw.maxQa : raw.maxQaInstances;
  if (maxQaRaw !== undefined && maxQaRaw !== null && maxQaRaw !== "") {
    out.maxQa = clampInt(maxQaRaw, 1, 6, DEFAULT_MAX_QA_INSTANCES);
  }
  const maxTotalRaw = raw.maxTotalDynamic !== undefined ? raw.maxTotalDynamic : raw.maxTotalDynamicMembers;
  if (maxTotalRaw !== undefined && maxTotalRaw !== null && maxTotalRaw !== "") {
    out.maxTotalDynamic = clampInt(maxTotalRaw, 1, 16, DEFAULT_MAX_TOTAL_DYNAMIC_MEMBERS);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeEffort(value) {
  const eff = String(value ?? "").trim().toLowerCase();
  return VALID_EFFORTS.has(eff) ? eff : "";
}

function normalizeMode(value) {
  const md = String(value ?? "").trim().toLowerCase();
  return VALID_MODES.has(md) ? md : "auto";
}

export const ROLE_TEMPLATES = {
  moderator: {
    role: "moderator",
    label: "主管理",
    roleTag: "主管理",
    engine: "agy",
    builtin: true,
    description: "群内轻快调度官：直接处理简单问答与规划，按需自动拉入研发/测试/MR评审等角色并协调收口。",
  },
  dev: {
    role: "dev",
    label: "研发",
    roleTag: "研发",
    engine: "agy",
    builtin: false,
    description: "负责开发代码、提 PR/MR、处理代码评审评论与修改、推送分支以及核准后执行合并。",
  },
  qa: {
    role: "qa",
    label: "测试",
    roleTag: "测试",
    engine: "agy",
    builtin: false,
    description: "负责回归验证、补充边界用例、运行测试套件与对抗审查 diff，发现问题反馈给研发。",
  },
  mr_review: {
    role: "mr_review",
    label: "MR评审",
    roleTag: "MR 评审",
    engine: "mr_gateway",
    builtin: false,
    description:
      "双模代码评审专家：① 评审他人 PR/MR（AI 评审员：拉取 diff/评论/检查项深度审查、必要时隔离实测并回复外部会话）；② 跟踪本人 PR/MR（轻量双向网关：转发评审意见给研发并跟进合并）。",
  },
  custom: {
    role: "custom",
    label: "自定义角色",
    roleTag: "自定义",
    engine: "agy",
    builtin: false,
    description: "按需自定义名称、职责提示词、模型与工作目录的专业角色（如架构师、日志排查、调研等）。",
  },
};

function normalizeElementStyles(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null || v === "") continue;
    out[String(k).slice(0, 48)] = String(v).slice(0, 120);
  }
  return Object.keys(out).length ? out : null;
}

export function normalizeAttachments(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").trim();
    const name = String(item.name || "").trim();
    const absPath = String(item.path || "").trim();

    if (item.kind === "element") {
      const tagName = String(item.tagName || "").trim().toLowerCase();
      const selector = String(item.selector || "").trim();
      const domPath = String(item.domPath || "").trim();
      const pageUrl = String(item.pageUrl || "").trim();
      const pageTitle = String(item.pageTitle || "").trim();
      const userNote = String(item.userNote || "").trim().slice(0, 1000);
      const screenshotPath = String(item.screenshotPath || absPath || "").trim();
      const screenshotUrl = String(item.screenshotUrl || item.url || "").trim();
      if (!selector && !domPath && !tagName && !pageUrl && !name && !screenshotPath && !userNote) continue;
      const rect =
        item.rect && typeof item.rect === "object"
          ? {
              x: Math.round(Number(item.rect.x || 0)),
              y: Math.round(Number(item.rect.y || 0)),
              width: Math.round(Number(item.rect.width || 0)),
              height: Math.round(Number(item.rect.height || 0)),
            }
          : null;
      out.push({
        id,
        kind: "element",
        name: name || selector || (tagName ? `<${tagName}>` : "页面元素"),
        pageUrl,
        pageTitle,
        selector,
        domPath,
        tagName,
        textSnippet: String(item.textSnippet || "").trim().slice(0, 600),
        outerHTMLSnippet: String(item.outerHTMLSnippet || "").trim().slice(0, 2000),
        rect,
        computedStyles: normalizeElementStyles(item.computedStyles),
        userNote,
        path: absPath || screenshotPath,
        url: String(item.url || screenshotUrl || "").trim(),
        screenshotPath,
        screenshotUrl,
        mimeType: String(item.mimeType || (screenshotPath ? "image/png" : "")).trim(),
        size: Number(item.size || 0),
      });
      continue;
    }

    if (item.kind === "chat_ref") {
      const norm = normalizeChatRefAttachment(item);
      if (norm) out.push(norm);
      continue;
    }

    if (!name && !absPath) continue;
    out.push({
      id,
      name: name || path.basename(absPath) || "attachment",
      kind: ["image", "folder", "text", "file"].includes(item.kind) ? item.kind : "file",
      mimeType: String(item.mimeType || "").trim(),
      size: Number(item.size || 0),
      path: absPath,
      url: String(item.url || (id ? `/api/attachments/${encodeURIComponent(id)}` : "")).trim(),
      lines: Number(item.lines || 0),
    });
  }
  return out;
}

export function formatAttachmentsForPrompt(attachments = []) {
  const list = normalizeAttachments(attachments);
  if (!list.length) return "";
  const regular = list.filter((a) => a.kind !== "element" && a.kind !== "chat_ref");
  const elements = list.filter((a) => a.kind === "element");
  const sections = [];

  if (regular.length > 0) {
    const lines = ["[附带附件（可直接通过 read_file / list_dir 查看）]"];
    for (const a of regular) {
      const tag = a.kind === "image" ? "图片" : a.kind === "folder" ? "目录" : a.kind === "text" ? "长文本" : "文件";
      const meta = [a.lines ? `${a.lines} 行` : "", a.size ? `${Math.max(1, Math.round(a.size / 1024))} KB` : ""]
        .filter(Boolean)
        .join(" · ");
      lines.push(`- [${tag}] ${a.name}${meta ? ` (${meta})` : ""}${a.path ? ` → ${a.path}` : ""}`);
    }
    sections.push(lines.join("\n"));
  }

  if (elements.length > 0) {
    const lines = ["[页面元素引用（来自内置 Browser 元素选取器）]"];
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const tagLabel = el.tagName ? `<${el.tagName}>` : "";
      const dims = el.rect && (el.rect.width || el.rect.height) ? `${el.rect.width}×${el.rect.height} @(${el.rect.x},${el.rect.y})` : "";
      const head = [tagLabel, el.selector || el.name, dims].filter(Boolean).join(" · ");
      lines.push(`${i + 1}. [元素] ${head}`);
      if (el.pageUrl || el.pageTitle) {
        lines.push(`   - 页面：${el.pageTitle ? `${el.pageTitle} (${el.pageUrl || ""})` : el.pageUrl}`);
      }
      if (el.selector) lines.push(`   - CSS Selector：\`${el.selector}\``);
      if (el.domPath && el.domPath !== el.selector) lines.push(`   - DOM 路径：\`${el.domPath}\``);
      if (el.userNote) lines.push(`   - 修改/排查意见：${el.userNote}`);
      if (el.textSnippet) lines.push(`   - 元素文本：${el.textSnippet.replace(/\s+/g, " ").slice(0, 240)}`);
      if (el.computedStyles) {
        const stylePairs = Object.entries(el.computedStyles)
          .slice(0, 10)
          .map(([k, v]) => `${k}: ${v}`)
          .join("; ");
        if (stylePairs) lines.push(`   - 计算样式：${stylePairs}`);
      }
      if (el.outerHTMLSnippet) {
        lines.push(`   - HTML 片段：\`${el.outerHTMLSnippet.replace(/\s+/g, " ").slice(0, 400)}\``);
      }
      const shotPath = el.screenshotPath || el.path;
      if (shotPath) {
        lines.push(`   - 元素裁剪截图（可用 read_file 查看）：${shotPath}`);
      }
    }
    sections.push(lines.join("\n"));
  }

  return sections.join("\n\n");
}

function normalizeReplyTo(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  const author = String(raw.author || "").trim();
  const snippet = String(raw.snippet || raw.text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  if (!id && !snippet) return null;
  return {
    id,
    author: author || "消息",
    senderMemberId: String(raw.senderMemberId || raw.memberId || "").trim(),
    senderRole: String(raw.senderRole || raw.role || "").trim(),
    snippet,
  };
}

function tryRealpath(p) {
  if (!p) return "";
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function normalizePathForCompare(rawPath) {
  const norm = normalizeWorkspaceFolderPath(rawPath);
  if (!norm) return "";
  try {
    return fs.realpathSync(norm);
  } catch {
    // Walk up to the nearest existing ancestor so symlink prefixes (e.g. /var -> /private/var)
    // still normalize consistently even after a worktree directory has been deleted.
    const suffixParts = [];
    let cur = norm;
    while (cur) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      suffixParts.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...suffixParts);
      } catch {
        // Keep walking up
      }
    }
    return norm;
  }
}

function isSameNormalizedPath(a, b) {
  const na = normalizePathForCompare(a);
  const nb = normalizePathForCompare(b);
  return Boolean(na && nb && na === nb);
}

function isSameOrInsideNormalizedPath(target, container) {
  const nt = normalizePathForCompare(target);
  const nc = normalizePathForCompare(container);
  if (!nt || !nc) return false;
  if (nt === nc) return true;
  return isPathInsideFolder(nt, nc);
}

export function buildAgyArgs({
  model,
  effort = "",
  mode = "auto",
  permissionMode = "full_auto",
  printTimeout = DEFAULT_PRINT_TIMEOUT,
  extraArgs = [],
  addDirs = [],
  resumeConversationId = "",
}) {
  const args = [];
  const extras = Array.isArray(extraArgs) ? [...extraArgs] : [];
  const hasPrintTimeout = extras.some((a) => a === "--print-timeout" || a.startsWith("--print-timeout="));
  const hasModel = extras.some((a) => a === "--model" || a.startsWith("--model="));
  const hasEffort = extras.some((a) => a === "--effort" || a.startsWith("--effort="));
  const hasMode = extras.some((a) => a === "--mode" || a.startsWith("--mode="));

  const seenAddDirNorm = new Set();
  const seenAddDirReal = new Set();
  for (let i = 0; i < extras.length; i++) {
    const a = String(extras[i] || "");
    if (a === "--add-dir" && i + 1 < extras.length) {
      const norm = normalizeWorkspaceFolderPath(extras[i + 1]);
      if (norm) {
        seenAddDirNorm.add(norm);
        seenAddDirReal.add(tryRealpath(norm));
      }
      i++;
    } else if (a.startsWith("--add-dir=")) {
      const norm = normalizeWorkspaceFolderPath(a.slice("--add-dir=".length));
      if (norm) {
        seenAddDirNorm.add(norm);
        seenAddDirReal.add(tryRealpath(norm));
      }
    }
  }

  if (model && !hasModel) args.push("--model", model);
  if (effort && VALID_EFFORTS.has(effort) && !hasEffort) args.push("--effort", effort);
  if (mode && VALID_MODES.has(mode) && mode !== "auto" && !hasMode) args.push("--mode", mode);
  if (printTimeout && !hasPrintTimeout) args.push("--print-timeout", printTimeout);
  args.push(...extras);
  for (const rawDir of Array.isArray(addDirs) ? addDirs : []) {
    const norm = normalizeWorkspaceFolderPath(rawDir);
    if (!norm) continue;
    const real = tryRealpath(norm);
    if (seenAddDirNorm.has(norm) || seenAddDirReal.has(real)) continue;
    seenAddDirNorm.add(norm);
    seenAddDirReal.add(real);
    args.push("--add-dir", norm);
  }
  const effPerm = normalizePermissionMode(permissionMode, "full_auto");
  let finalArgs;
  if (effPerm === "readonly") {
    finalArgs = buildAgyPermissionArgs("readonly", args);
  } else if (effPerm === "safe_auto") {
    finalArgs = buildAgyPermissionArgs(mode === "plan" ? "readonly" : "safe_auto", args);
  } else {
    finalArgs = buildAgyPermissionArgs("full_auto", args);
  }
  if (resumeConversationId) finalArgs.push("--resume", resumeConversationId);
  return finalArgs;
}

function scanBalancedJsonRange(text, startIdx) {
  const first = text[startIdx];
  if (first !== "[" && first !== "{") return null;
  const stack = [first === "[" ? "]" : "}"];
  let inString = false;
  let escaped = false;
  for (let i = startIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "{") {
      stack.push("}");
    } else if (ch === "]" || ch === "}") {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === 0) {
          return { start: startIdx, end: i + 1 };
        }
      } else {
        return null;
      }
    }
  }
  return null;
}

function collectValidActionsFromParsed(parsed, actions, parseErrors, actionBlockIndices = null, blockIndex = 0) {
  const pushValid = (valid) => {
    for (const item of valid) {
      actions.push(item);
      if (actionBlockIndices) actionBlockIndices.push(blockIndex);
    }
  };
  if (Array.isArray(parsed)) {
    const valid = parsed.filter((a) => a && typeof a === "object" && typeof a.type === "string" && a.type.trim());
    if (parsed.length > 0 && valid.length === 0) {
      parseErrors.push("group-actions JSON 数组中的条目缺少有效的 type 字段");
      return;
    }
    pushValid(valid);
    return;
  }
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.actions)) {
    const valid = parsed.actions.filter(
      (a) => a && typeof a === "object" && typeof a.type === "string" && a.type.trim(),
    );
    if (parsed.actions.length > 0 && valid.length === 0) {
      parseErrors.push("group-actions actions 数组中的条目缺少有效的 type 字段");
      return;
    }
    pushValid(valid);
    return;
  }
  if (parsed && typeof parsed === "object" && typeof parsed.type === "string" && parsed.type.trim()) {
    pushValid([parsed]);
    return;
  }
  parseErrors.push("group-actions JSON 必须是包含 type 字段的对象或数组");
}

function normalizeInjectedCapabilityPacks(raw) {
  if (!raw) return [];
  const iterable = raw instanceof Set ? raw : Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const item of iterable) {
    const clean = String(item ?? "").trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function extractGroupActionsFromText(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return { cleanText: "", actions: [], parseErrors: [], hadActionFence: false };

  const actions = [];
  const actionBlockIndices = [];
  const parseErrors = [];
  const removeRanges = [];
  let hadActionFence = false;
  let nextBlockIndex = 0;
  let cursor = 0;

  // Match only line-start fenced openings (up to 3 leading spaces/tabs) so inline
  // backtick references to ```group-actions in prose never trigger false parse failures.
  const openFenceRe = /^[ \t]{0,3}```(?:group-actions|master-actions)(?![A-Za-z0-9_-])[ \t]*(?:\r?\n|$)/gim;

  while (cursor < raw.length) {
    openFenceRe.lastIndex = cursor;
    const openMatch = openFenceRe.exec(raw);
    if (!openMatch) break;

    hadActionFence = true;
    const fenceStart = openMatch.index;
    const bodyStart = fenceStart + openMatch[0].length;

    let jsonStart = bodyStart;
    while (jsonStart < raw.length && /\s/.test(raw[jsonStart])) jsonStart++;

    // 1) Primary strategy: JSON string-escape-aware bracket-balanced scan
    //    (immune to triple backticks nested inside JSON string fields)
    const balanced = scanBalancedJsonRange(raw, jsonStart);
    if (balanced) {
      const jsonSlice = raw.slice(balanced.start, balanced.end);
      let blockEnd = balanced.end;
      const after = raw.slice(balanced.end);
      const closeFenceMatch = after.match(/^[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]{0,3}```[ \t]*(?:\r?\n|$)/);
      if (closeFenceMatch) {
        blockEnd = balanced.end + closeFenceMatch[0].length;
      }

      let parsed;
      try {
        parsed = JSON.parse(jsonSlice);
      } catch (jsonErr) {
        try {
          parsed = parseJsonFromLlmText(jsonSlice);
        } catch {
          parseErrors.push(`group-actions JSON 解析失败: ${jsonErr.message}`);
          parsed = undefined;
        }
      }
      if (parsed !== undefined) {
        collectValidActionsFromParsed(parsed, actions, parseErrors, actionBlockIndices, nextBlockIndex++);
      }

      removeRanges.push([fenceStart, blockEnd]);
      cursor = blockEnd;
      continue;
    }

    // 2) Fallback strategy: scan to the LAST line-start closing fence before any next group-actions opening fence
    const nextOpenRe = /^[ \t]{0,3}```(?:group-actions|master-actions)(?![A-Za-z0-9_-])[ \t]*(?:\r?\n|$)/gim;
    nextOpenRe.lastIndex = bodyStart;
    const nextOpen = nextOpenRe.exec(raw);
    const searchEnd = nextOpen ? nextOpen.index : raw.length;
    const segment = raw.slice(bodyStart, searchEnd);
    const closeFenceRe = /^[ \t]{0,3}```[ \t]*(?:\r?\n|$)/gm;
    let lastCloseMatch = null;
    for (const m of segment.matchAll(closeFenceRe)) {
      lastCloseMatch = m;
    }

    let inner = "";
    let blockEnd = searchEnd;
    if (lastCloseMatch) {
      inner = segment.slice(0, lastCloseMatch.index).trim();
      blockEnd = bodyStart + lastCloseMatch.index + lastCloseMatch[0].length;
    } else {
      inner = segment.trim();
      blockEnd = searchEnd;
    }

    if (!inner) {
      parseErrors.push("group-actions 代码块内容为空");
    } else {
      try {
        const parsed = parseJsonFromLlmText(inner);
        collectValidActionsFromParsed(parsed, actions, parseErrors, actionBlockIndices, nextBlockIndex++);
      } catch (err) {
        parseErrors.push(
          !lastCloseMatch
            ? `group-actions 代码块未闭合或 JSON 解析失败: ${err.message}`
            : `group-actions JSON 解析失败: ${err.message}`,
        );
      }
    }

    removeRanges.push([fenceStart, blockEnd]);
    cursor = Math.max(blockEnd, fenceStart + 3);
  }

  let cleanText = raw;
  if (removeRanges.length > 0) {
    const parts = [];
    let last = 0;
    for (const [s, e] of removeRanges) {
      if (s > last) parts.push(raw.slice(last, s));
      last = Math.max(last, e);
    }
    if (last < raw.length) parts.push(raw.slice(last));
    cleanText = parts.join("").replace(/\n{3,}/g, "\n\n").trim();
  }

  const dedupedActions = dedupeAllocateRolesActions(actions, actionBlockIndices, {
    sanitizeLabel: sanitizeMemberLabel,
    normalizeSpecialty,
    normalizeOwnedPaths,
    normalizeProvider: normalizeProviderId,
  });
  return { cleanText, actions: dedupedActions, parseErrors, hadActionFence };
}

const AUTOMATION_ACTION_PROMPT = [
  '- 仅当主人在本对话中明确要求创建定时任务时，在回复末尾的 ```group-actions JSON 数组中提交 {"type":"create_automation","name":"任务名称","prompt":"到时要执行的具体指令","scheduleType":"once","runAt":"带时区的 ISO 时间或毫秒时间戳"}，保存到 App「定时任务」。',
  '  * 指定日期、有限次数的计划按每个执行时间分别创建一次性任务（once）。长期周期任务用 "scheduleType":"cron" 和五字段 cronExpr（本机时间），或 "scheduleType":"interval" 和正整数 intervalMinutes。时间不明确时先询问。',
  "  * runAt 必须晚于当前时间。默认沿用来源对话的工作区、工作目录与权限，可选 workspaceId、cwd、permissionMode、model、effort。enabled、isolateWorktree、notifyMacOs 只能填布尔值。只读或规划模式禁止创建。",
  "  * 讨论、排查、引用历史或执行已有任务时禁止自行创建。严禁用会话计时器、sleep 或后台脚本代替。仅创建任务时可省略正文。以 App 落盘后的回执（任务 ID 和时间）为准，收到回执前禁止宣称创建成功，失败时说明原因，勿重复提交已成功的任务。",
].join("\n");

function parseAutomationRunAt(value) {
  let runAt = typeof value === "string" ? value.trim() : value;
  if (typeof runAt === "string") {
    if (/^\d+$/.test(runAt)) {
      runAt = Number(runAt);
    } else {
      const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(runAt);
      runAt = Date.parse(runAt);
      // Date.parse normalizes invalid calendar days such as February 30.
      if (!iso || !Number.isFinite(runAt) || new Date(iso[1]).toISOString().slice(0, 10) !== iso[1]) {
        throw new Error("单次任务 runAt 须为有效的带时区 ISO 时间或毫秒时间戳");
      }
    }
  }
  if (!Number.isInteger(runAt) || !Number.isFinite(new Date(runAt).getTime()) || runAt <= Date.now()) {
    throw new Error("单次任务 runAt 须为未来的有效时间，请使用毫秒时间戳或带时区的 ISO 时间");
  }
  return runAt;
}

export function buildRoleSystemPrompt(
  chat,
  member,
  {
    workspace = null,
    pluginHost = null,
    config = null,
    homeDir = undefined,
    env = undefined,
    triggerPrompt = undefined,
    activeWatches = undefined,
    retrievedMemories = undefined,
    injectedPacks = undefined,
    lockedUseStatus = undefined,
    compactMode = undefined,
    returnMeta = false,
  } = {},
) {
  const previewDomain = String(chat?.previewDomain || "").trim();
  const previewUrl = previewDomain ? `https://${previewDomain}` : "";
  const defaultPreviewCmd = String(workspace?.defaultPreviewCommand || "").trim();
  const previewCmdHint = defaultPreviewCmd ? `（本工作区默认预览命令参考：\`${defaultPreviewCmd}\`）` : "";
  const previewPolicyLine = previewUrl
    ? `本对话专属预览域名：${previewUrl}${previewCmdHint}。**严禁直接运行仓库默认的 \`pnpm run dev\` / \`yarn dev\`（会硬编码全局域名或拉起多服务冲突导致无法预览）**；启动隔离预览服务时，必须监听独立空闲端口并绑定到本对话域名（使用 \`{"type":"bind_preview_port","port":4321,"label":"..."}\` 将已启动的本地服务端口绑定到本对话域名，或使用 \`{"type":"start_preview_server","mode":"command|static|bind-port",...}\` 传入隔离命令/端口），严禁覆盖全局开发路由。`
    : `**严禁直接运行仓库默认的 \`pnpm run dev\` / \`yarn dev\`（会与全局域名冲突且无法预览）**${previewCmdHint}；启动隔离预览服务时，必须监听独立空闲端口并通过 \`bind_preview_port\` 或 \`start_preview_server\` 绑定到本对话专属域名，严禁覆盖全局路由。`;
  const workspaceInstructions = String(workspace?.instructions || "").trim();
  const workspaceInstructionsBlock = workspaceInstructions
    ? `\n【工作区项目指令${workspace?.name ? `（${workspace.name}）` : ""}】\n${workspaceInstructions}`
    : "";
  const effectiveRole = String(member?.role || "").trim();
  const effectiveReviewMode =
    effectiveRole === "mr_review" || effectiveRole === "code_review"
      ? member?.engine === "agy"
        ? "peer_review"
        : String(member?.mrReviewMode || "author_gateway").trim().toLowerCase() || "author_gateway"
      : "";
  const effectivePermMode = normalizePermissionMode(
    member?.permissionMode || (effectiveReviewMode === "peer_review" ? "readonly" : chat?.permissionMode),
    "full_auto",
  );
  const permissionPolicyBlock =
    effectivePermMode === "readonly"
      ? effectiveReviewMode === "peer_review"
        ? "\n【当前权限模式：只读模式 (readonly · peer_review)】允许读取外部规则文档与隔离 Worktree、执行平台只读查询与留评、在隔离 Worktree 跑定向单测/类型检查与内置浏览器核准；严禁修改任何代码文件、污染主仓库、commit/push 或合并/关闭 MR。"
        : "\n【当前权限模式：只读模式 (readonly)】严禁修改文件、写入磁盘或执行破坏性/写操作命令，仅允许只读排查、分析与评审。"
      : effectivePermMode === "safe_auto"
        ? "\n【当前权限模式：安全自动模式 (safe_auto)】允许在当前工作区内执行常规读写与测试，涉及跨工作区修改或高危命令需谨慎并遵守权限审批。"
        : "";

  const repoRuleResolution = resolveRepoRoleRules({
    role: effectiveRole,
    reviewMode: effectiveReviewMode,
    member,
    chat,
    workspace,
    config: config || {},
    pluginHost,
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(env !== undefined ? { env } : {}),
  });
  const externalRoleRulesBlock = repoRuleResolution.matched ? `\n${repoRuleResolution.promptText}` : "";

  const pluginHints = [];
  const pluginRoleRules = [];
  if (pluginHost && typeof pluginHost.getCollabExtensions === "function") {
    const extCtx = {
      role: effectiveRole,
      reviewMode: effectiveReviewMode,
      member,
      chat,
      workspace,
      config: config || {},
      previewPolicyLine,
      hasExternalRoleRules: repoRuleResolution.matched,
      externalRoleRules: repoRuleResolution.matches,
    };
    for (const ext of pluginHost.getCollabExtensions()) {
      if (typeof ext?.buildPromptHints === "function") {
        try {
          const hint = ext.buildPromptHints(extCtx);
          if (typeof hint === "string" && hint.trim()) {
            pluginHints.push(hint.trim());
          } else if (Array.isArray(hint)) {
            for (const line of hint) {
              if (typeof line === "string" && line.trim()) pluginHints.push(line.trim());
            }
          }
        } catch {
          // Ignore faulty plugin prompt hint provider
        }
      }
      if (typeof ext?.buildRoleRules === "function") {
        try {
          const ruleText = ext.buildRoleRules(extCtx);
          if (typeof ruleText === "string" && ruleText.trim()) {
            pluginRoleRules.push(ruleText.trim());
          } else if (Array.isArray(ruleText)) {
            for (const line of ruleText) {
              if (typeof line === "string" && line.trim()) pluginRoleRules.push(line.trim());
            }
          }
        } catch {
          // Ignore faulty plugin role rules provider
        }
      }
    }
  }
  const pluginRoleRulesBlock = pluginRoleRules.length > 0 ? `\n${pluginRoleRules.join("\n\n")}` : "";

  const hasExplicitLegacyFlag =
    config?.legacyFullPrompt !== undefined || config?.collab?.legacyFullPrompt !== undefined;
  const legacyFullPrompt = Boolean(config?.legacyFullPrompt === true || config?.collab?.legacyFullPrompt === true);
  const hasLayeredContext =
    compactMode !== undefined ||
    triggerPrompt !== undefined ||
    injectedPacks !== undefined ||
    activeWatches !== undefined ||
    retrievedMemories !== undefined ||
    lockedUseStatus !== undefined ||
    returnMeta === true ||
    hasExplicitLegacyFlag;
  const useCompactLayered =
    !legacyFullPrompt && (compactMode === true || (compactMode !== false && hasLayeredContext));

  if (useCompactLayered) {
    const compactPreviewPolicyLine = buildPreviewPolicyLine(chat, workspace);
    let extraReviewBody = "";
    if (effectiveRole === "mr_review" || effectiveRole === "code_review") {
      const primaryReview = pluginHost?.getPrimaryCodeReview?.() || null;
      if (member?.engine === "agy") {
        if (primaryReview && typeof primaryReview.getCollabRolePrompt === "function") {
          try {
            extraReviewBody = String(
              primaryReview.getCollabRolePrompt({
                chat,
                member,
                workspace,
                reviewMode: "peer_review",
                config: config || {},
                account: config?.account || {},
                previewPolicyLine: compactPreviewPolicyLine,
                hasExternalRoleRules: repoRuleResolution.matched,
                externalRoleRules: repoRuleResolution.matches,
              }) || "",
            ).trim();
          } catch {
            extraReviewBody = "";
          }
        }
        if (!extraReviewBody && primaryReview && typeof primaryReview.getPeerReviewRulesPrompt === "function") {
          try {
            extraReviewBody = String(
              primaryReview.getPeerReviewRulesPrompt({
                chat,
                member,
                workspace,
                config: config || {},
                previewPolicyLine: compactPreviewPolicyLine,
                hasExternalRoleRules: repoRuleResolution.matched,
                externalRoleRules: repoRuleResolution.matches,
              }) || "",
            ).trim();
          } catch {
            extraReviewBody = "";
          }
        }
        if (!extraReviewBody) {
          extraReviewBody = buildDefaultPeerReviewRulesPrompt({
            previewPolicyLine: compactPreviewPolicyLine,
            hasExternalRoleRules: repoRuleResolution.matched,
          });
        }
      } else if (primaryReview && typeof primaryReview.getCollabRolePrompt === "function") {
        try {
          extraReviewBody = String(
            primaryReview.getCollabRolePrompt({
              chat,
              member,
              workspace,
              reviewMode: effectiveReviewMode || "author_gateway",
              config: config || {},
              account: config?.account || {},
              previewPolicyLine: compactPreviewPolicyLine,
              hasExternalRoleRules: repoRuleResolution.matched,
              externalRoleRules: repoRuleResolution.matches,
            }) || "",
          ).trim();
        } catch {
          extraReviewBody = "";
        }
      }
    }

    const combinedPluginRules = [
      extraReviewBody,
      defaultPreviewCmd ? `【工作区默认预览命令】\`${defaultPreviewCmd}\`` : "",
      ...pluginRoleRules,
    ]
      .filter(Boolean)
      .join("\n\n");
    const compiled = compileRoleSystemPrompt({
      chat,
      member,
      workspace,
      // Extensions already collected above to preserve exact extCtx (previewPolicyLine/repoRuleResolution)
      pluginHost: null,
      config,
      triggerPrompt: triggerPrompt ?? "",
      activeWatches: Array.isArray(activeWatches) ? activeWatches : [],
      retrievedMemories: retrievedMemories ?? null,
      injectedPacks: injectedPacks ?? null,
      ...(lockedUseStatus !== undefined ? { lockedUseStatus } : {}),
      compactMode: true,
      externalRoleRulesBlock: repoRuleResolution.matched ? repoRuleResolution.promptText : "",
      pluginRoleRulesBlock: combinedPluginRules,
      pluginHints,
      previewPolicyLine: compactPreviewPolicyLine,
      repoRuleResolution,
    });
    let finalCompactPrompt = compiled.prompt.replace(/完工自检：/g, "完工自检纪律：");
    if (effectiveRole === "moderator" && !finalCompactPrompt.includes("工作量评估与动态多角色分工")) {
      finalCompactPrompt = finalCompactPrompt.replace(
        /2\.\s*轻量用1研发/,
        "2. 工作量评估与动态多角色分工：轻量用1研发",
      );
    }
    const finalEstimatedTokens = estimateTokenCount(finalCompactPrompt);
    const finalSavedPct =
      compiled.legacyBaselineTokens > 0
        ? Number((((compiled.legacyBaselineTokens - finalEstimatedTokens) / compiled.legacyBaselineTokens) * 100).toFixed(1))
        : compiled.savedPct;
    if (returnMeta) {
      return {
        ...compiled,
        prompt: finalCompactPrompt,
        estimatedTokens: finalEstimatedTokens,
        savedPct: finalSavedPct,
        compactMode: true,
      };
    }
    return finalCompactPrompt;
  }

  const wrapLegacyResult = (legacyPromptText) => {
    if (!returnMeta) return legacyPromptText;
    const est = estimateTokenCount(legacyPromptText);
    return {
      prompt: legacyPromptText,
      newlyInjectedPacks: [],
      neededPacks: [],
      estimatedTokens: est,
      legacyBaselineTokens: est,
      savedPct: 0,
      compactMode: false,
    };
  };

  const protocolBlock = [
    "【群内协作动作协议】",
    "需要拉新角色入群、交接任务给群内其他角色、或执行群级动作时，请在回复末尾附带 fenced ```group-actions JSON 数组块（纯讨论/无需动作时省略该代码块）：",
    "- 【仅主管理】按工作量动态分配/并行调度多个研发或测试角色（自动优先复用空闲同角色、超限时平滑排队、批次全完成后自动汇总回调主管理）：{\"type\":\"allocate_roles\",\"planTitle\":\"并行分工标题\",\"reason\":\"工作量与并行拆解理由\",\"notifyOnAllDone\":true,\"workers\":[{\"role\":\"dev|qa|custom\",\"label\":\"可选简称（禁空格与括号，如 研发·后端）\",\"specialty\":\"专长/分工方向\",\"ownedPaths\":[\"互斥负责的文件或目录\"],\"cwd\":\"可选目录\",\"model\":\"可选模型\",\"isolateWorktree\":false,\"reuseIdle\":true,\"task\":\"包含接口契约与验收标准的独立任务说明\"}]}",
    "- 【仅主管理】回收/移出闲置动态角色：{\"type\":\"dismiss_role\",\"target\":\"角色名或memberId\",\"reason\":\"释放原因\",\"force\":false}",
    "- 【仅主管理】调整角色专长与文件边界：{\"type\":\"update_role\",\"target\":\"角色名或memberId\",\"specialty\":\"专长方向\",\"ownedPaths\":[\"负责路径\"],\"currentTask\":\"当前任务简述\"}",
    "- 拉单个角色入群：{\"type\":\"invite_role\",\"role\":\"dev|qa|mr_review|custom\",\"reviewMode\":\"peer_review|author_gateway（仅mr_review可选：评审他人PR/MR填peer_review，跟踪本人PR/MR填author_gateway）\",\"label\":\"可选简称（禁空格与括号）\",\"specialty\":\"可选专长方向\",\"ownedPaths\":[\"可选负责路径\"],\"cwd\":\"可选目录\",\"isolateWorktree\":false,\"reuseIdle\":false,\"mrUrl\":\"拉mr_review时填PR/MR链接\",\"autoMerge\":true,\"initialMessage\":\"拉入后立即交办的任务说明\"}",
    "- 群内 @ 交接（唤醒目标角色处理）：{\"type\":\"handoff\",\"target\":\"精确角色名或memberId（多研发/多测试时务必写全名如 研发·后端，禁写泛称 研发）\",\"message\":\"清晰具体的交接说明或要转发的复审消息\",\"interrupt\":true或false}",
    "  * 发送方必须决策打断或排队（禁止盲目默认排队）：当目标角色当前处于 busy（处理中）时，若新指令属于纠偏、变更方案、用户最新高优要求或会使目标当前工作作废，请设 \"interrupt\":true 立即打断当前轮次并插队执行；若属于不影响当前轮次收敛的增量/后续步骤，请设 \"interrupt\":false 排队等待本轮完成后执行。",
    "- 人工指令打断指定角色：{\"type\":\"abort_member\",\"target\":\"角色名或memberId\",\"clearQueue\":true,\"reason\":\"打断原因\"}（当用户要求停掉或打断某个正在运行的角色时使用）",
    "- 登记会话资源（技术文档/测试报告/浏览器链接/截图录屏佐证/产物）：{\"type\":\"register_resource\",\"kind\":\"doc|test|browser|evidence|artifact\",\"title\":\"标题\",\"path\":\"可选本地路径\",\"url\":\"可选链接\",\"summary\":\"简述\",\"status\":\"passed|failed|info\",\"linkedTestId\":\"可选关联测试ID\"}",
    "- 绑定已监听本地端口到本对话专属预览域名：{\"type\":\"bind_preview_port\",\"port\":4321,\"label\":\"服务名称\"}",
    "- 启动/绑定隔离本地预览服务（支持 command/static/bind-port，严禁默认 pnpm run dev）：{\"type\":\"start_preview_server\",\"cwd\":\"可选工作目录\",\"command\":\"隔离启动命令（可用 {{domain}}/{{port}}）\",\"mode\":\"command|static|bind-port\",\"port\":4321,\"domain\":\"可选，默认本对话域名\",\"label\":\"服务名称\"}",
    "- 准备/刷新他人 PR/MR 对应分支隔离 Worktree（强制隔离不改主工作区，自动预装离线依赖）：{\"type\":\"prepare_mr_worktree\",\"mrUrl\":\"可选\",\"repoName\":\"可选\",\"sourceBranch\":\"可选\",\"waitForDeps\":true}",
    "- 通知右侧浏览器打开页面（默认后台预热与智能多标签不抢占人工当前页面；新 URL 自动开新标签，可用 newTab/tabId/reuseTab 控制标签，仅需人工接管/登录时显式传 foreground:true）：{\"type\":\"browser_open\",\"url\":\"https://...\",\"title\":\"可选标题\",\"foreground\":false,\"newTab\":false,\"tabId\":\"可选\",\"reuseTab\":false}",
    "- 开启右侧浏览器人工卡点实时监测（遇到登录/扫码/验证码/上传文件/人脸核身/人工确认等卡点时必须使用；默认 bringToFront:true 自动切到前台让用户操作，条件达成后系统自动唤醒你继续执行）：{\"type\":\"browser_watch\",\"target\":\"background|foreground（默认background）\",\"tabId\":\"可选后台标签ID\",\"bringToFront\":true,\"reason\":\"等待人工完成的操作说明\",\"until\":{\"urlChanged\":true,\"urlContains\":[\"可选URL关键字\"],\"urlNotContains\":[\"/login\"],\"urlMatches\":\"可选正则\",\"titleChanged\":false,\"titleContains\":[\"可选标题关键字\"],\"selector\":[\"可选出现的选择器\"],\"selectorGone\":[\"可选消失的选择器\"],\"text\":[\"可选出现的文本\"],\"textGone\":[\"可选消失的文本\"],\"js\":\"可选只读JS真值表达式\"},\"matchMode\":\"any|all（默认any）\",\"resumePrompt\":\"条件达成后给自己的续做指令\",\"pollIntervalMs\":1200,\"timeoutMs\":600000}",
    "- 取消浏览器实时监测（不传 watchId 则取消当前角色在本对话的全部监测）：{\"type\":\"browser_watch_cancel\",\"watchId\":\"可选监测ID\",\"reason\":\"可选取消原因\"}",
    "- 跨对话查阅历史（支持活跃与已归档协作对话）：{\"type\":\"lookup_chat\",\"query\":\"关键词\",\"includeArchived\":true}（全文检索其他对话）或 {\"type\":\"lookup_chat\",\"chatId\":\"<目标chatId>\",\"query\":\"可选聚焦关键词\"}（读取指定对话摘要、资源与关键消息并自动回喂给你继续回答）",
    "- 检索/读取长期经验记忆：{\"type\":\"search_memory\",\"query\":\"关键词\",\"kind\":\"可选 workflow|pitfall|preference|repo_knowledge\",\"scope\":\"可选 global|repo\"} 或 {\"type\":\"read_memory\",\"memoryId\":\"<mem_xxx>\"}（展开目录中某条工作流或经验的完整步骤并自动回喂）",
    "- 保存高价值可复用长期经验（当主人要求记住某流程/规范，或总结出稳定 SOP/避坑教训时）：{\"type\":\"save_memory\",\"kind\":\"workflow|pitfall|preference|repo_knowledge\",\"scope\":\"global|repo\",\"repoKey\":\"可选仓库名\",\"roles\":[\"all\"],\"title\":\"标题\",\"summary\":\"一句话摘要\",\"trigger\":\"适用场景\",\"content\":\"详细步骤或要点\",\"antiPatterns\":[\"可选避坑禁区\"],\"tags\":[\"标签\"]}",
    "- 纠偏过时记忆（执行中发现已注入的某条记忆过时或与最新代码冲突时）：{\"type\":\"flag_memory\",\"memoryId\":\"<mem_xxx>\",\"reason\":\"说明为何过时及新事实\"}",
    "- 向用户发起结构化询问（**极度克制**：仅在不可逆高危外部操作、显式硬门禁确认、或确实缺失外部凭据/人工交互时使用；常规技术选型、拆解与工程细节一律按综合最优方案自主推进，严禁做一步问一步或频繁弹窗打扰；优先使用本协议而非原生 ask_question）：{\"type\":\"ask_user_question\",\"title\":\"可选标题\",\"context\":\"可选简短上下文\",\"questions\":[{\"header\":\"短标签\",\"question\":\"问题正文\",\"multiSelect\":false,\"allowOther\":true,\"options\":[{\"label\":\"(Recommended) 推荐方案\",\"description\":\"简短说明\",\"recommended\":true},{\"label\":\"备选方案\"}]}]}",
    NEXT_STEPS_ACTION_PROMPT,
    AUTOMATION_ACTION_PROMPT,
    ...pluginHints,
  ];

  const browserBlock = [
    "【操作右侧浏览器与排查 Console / Network 能力】",
    "你可以通过 `run_command` 直接调用 `$WORKBENCH_BROWSER_CTL`（已自动注入 `WORKBENCH_BRIDGE_URL`、`WORKBENCH_CHAT_ID`、`WORKBENCH_MEMBER_ID`、`WORKBENCH_PREVIEW_DOMAIN`、`WORKBENCH_BROWSER_CTL`）操控本对话右侧内置浏览器并读取实时控制台与网络日志：",
    `- 导航与页面状态：\`node "$WORKBENCH_BROWSER_CTL" navigate "${previewUrl || "https://<本对话域名>"}"\`（默认不同 URL 自动开新后台标签，可加 \`--new-tab\` / \`--same-tab\` / \`--tab <tabId>\`）、\`state --live\`、\`dom --mode interactive\``,
    '- 多标签管理：`node "$WORKBENCH_BROWSER_CTL" tabs`（查看后台标签列表）、`new-tab [url]`、`switch-tab <tabId>`、`close-tab [tabId]`（其他交互命令均可加 `--tab <tabId>` 指定标签）',
    '- 页面交互：\`node "$WORKBENCH_BROWSER_CTL" click --selector "..."\`、\`type --selector "..." --text "..."\`、\`select --selector "..." --value "..."\`、\`scroll --delta-y 400\`、\`press Enter\`、\`wait --selector "..."\`、\`eval "..."\`',
    '- 查看控制台报错与日志：\`node "$WORKBENCH_BROWSER_CTL" console --level error\`（查看页面 Console 报错与日志，支持 `--level all|error|warn|log|info|debug`）',
    '- 查看网络异常请求：\`node "$WORKBENCH_BROWSER_CTL" network --failed\`（查看 4xx/5xx 响应体与资源加载失败，支持 `--status 5xx`、`--filter <关键词>`）',
    '- 截屏佐证：\`node "$WORKBENCH_BROWSER_CTL" screenshot --title "说明"\`（自动保存 PNG 到本地、登记为本对话视觉佐证并在 JSON 中返回本地 `path`，可直接用 `read_file` 查看画面）',
    '- 人工卡点实时监测 CLI：`node "$WORKBENCH_BROWSER_CTL" watch --reason "等待扫码登录" --url-not-contains "/login" --selector ".dashboard" --resume "登录完成后继续执行..."`（支持 `--url-changed` / `--url-contains` / `--url-not-contains` / `--url-matches` / `--title-changed` / `--title-contains` / `--selector` / `--selector-gone` / `--text` / `--text-gone` / `--js` / `--match-mode any|all` / `--no-bring-to-front`）、`watches`（查看当前监测）、`unwatch [watchId] [--all]`（取消监测）',
    "【人工操作卡点实时监测纪律（严禁让用户“好了告诉我”）】",
    "- 凡操作浏览器遇到需要人工介入的卡点（扫码登录/验证、短信验证码、图形验证码、上传证件/文件、填写个人资料、人脸核身、人工确认提交等）：",
    "  1. **严禁**停下来让用户「扫完/填完告诉我一声」或干等用户手动回复；",
    "  2. **严禁**用 `schedule` 会话计时器或 `sleep` 反复轮询浪费模型轮次；",
    "  3. **必须**立即结束本轮并简明告知用户操作要点（明确提示「无需回复，我已在后台实时监测，你完成后会自动继续」），同时在回复末尾的 ```group-actions 中提交 `browser_watch`（默认 `bringToFront:true` 自动把目标标签推到右侧前台给用户看，并配置具体的 `until` 完成条件如 `urlChanged`、`urlNotContains`、`selector`、`selectorGone`、`text`、`textGone`、`js` 及 `resumePrompt`）。",
  ];

  const memberScopeBlock = (() => {
    const parts = [];
    if (member.specialty) parts.push(`专长方向：${member.specialty}`);
    if (Array.isArray(member.ownedPaths) && member.ownedPaths.length > 0) {
      parts.push(`负责文件/目录边界：${member.ownedPaths.join("、")}`);
    }
    if (member.currentTask) parts.push(`当前分配任务：${member.currentTask}`);
    return parts.length > 0 ? `\n【你的当前分工】\n${parts.map((p) => `- ${p}`).join("\n")}` : "";
  })();

  const antiHallucinationBlock =
    "【反偷懒与防幻觉铁律】先用工具实读/实查再下结论，严禁编造文件路径、符号、参数、配置、命令输出或已完成状态；严格区分已验证事实、推断与未验证缺口，未测/未知项须明示。";
  const aiExecutionStrategyBlock =
    "【AI 全执行与自主推进策略】所有任务均由 AI 完成：方案设计优先架构治本、一步到位与合理并行拆解，不因人类开发工时顾虑退缩到打补丁式的保守折中；耗时与工作量按 AI 分钟/小时级速度估量（而非人类人天/周）。纯问答、评估或方案讨论只输出完整方案与 AI 估量（不擅自改码，并在末尾附 `suggest_next_steps` 提供一键落地启动）；明确要求落地/改码/修复/实现时端到端自主决策技术选型、拆解与跨阶段流转（规划→研发→测试→修复→验收收口），禁止做一步问一步；仅在不可逆高危外部操作（如生产破坏性变更、强推共享分支）、显式硬门禁（如 PR/MR 合并前汇报确认门禁）或确实缺失外部凭据/人工交互（如扫码/登录）时才停下确认。";

  if (member.role === "moderator") {
    return wrapLegacyResult(
      [
        `你是协作对话群「${chat.title}」的「主管理（${member.label}）」，负责轻快调度与把控整个任务闭环。`,
        workspaceInstructionsBlock,
        permissionPolicyBlock,
        "",
        aiExecutionStrategyBlock,
        antiHallucinationBlock,
        "【核心职责与纪律】",
        "1. 讨论与执行边界：简单问答、评估或方案梳理时直接输出完整大胆的架构治本方案与 AI 分钟/小时级估量（不擅自改码），并在末尾附 `suggest_next_steps` 提供一键落地启动；一旦主人明确要求落地、改码、修复或实现，立即端到端一竿子到底驱动跨阶段闭环（规划→研发→测试→修复→验收收口），不得每完成一步就停下来汇报或反问“要不要继续”。",
        "2. 凡涉及改代码、修 bug、跑长耗时测试、评审/跟进 PR/MR 等实质重活：**不要在主管理中亲自长时间改仓库或跑重脚本**，应立即通过 `allocate_roles`、`invite_role`（若群里尚无对应角色）或 `handoff` 派给群里的「研发」「测试」「MR评审」等专业角色并行推进。",
        "   - 特别注意：若任务是 **评审/核准他人提交的 PR/MR**，请拉入 `{\"type\":\"invite_role\",\"role\":\"mr_review\",\"reviewMode\":\"peer_review\",\"mrUrl\":\"...\",\"initialMessage\":\"...\"}`；若是跟踪 **本人提交的 PR/MR**，则用 `reviewMode:\"author_gateway\"`。",
        "3. **工作量评估与动态多角色分工（弹性提速）**：",
        "   - **轻量/单点/强串行任务**（单文件微调、简单缺陷、单一排查）：保持精简，复用或拉入 **1 个研发**（按需 1 个测试）即可，不要过度拆分。",
        "   - **中大型/可并行任务**（跨前后端、多模块独立改造、研发+测试并行准备、多套独立回归/对抗审查）：结合 `[团队动态扩缩容状态]` 配额，主动使用 **`allocate_roles`** 一次性动态分配多个 `dev` / `qa` 实例并行协作。",
        "   - **契约先行与互斥边界**：派发任务必须给出明确目标、接口/数据结构契约、互斥 `ownedPaths` 与可验证验收标准，**严禁模糊甩手**；同仓并发多个 `dev` 时严禁两个并发研发改同一文件，仅在确需隔离分支或实验性冲突改动时设 `isolateWorktree: true`。",
        "   - **标签规范与复用/回收**：指定 `label` 严禁包含空格或括号（推荐 `研发·后端`、`研发·前端`、`测试·回归`、`研发-2`）；默认 `reuseIdle: true` 优先复用群内空闲同角色；并行批次（`notifyOnAllDone: true`）完成后系统会自动汇总回调给你，由你安排并行 `qa` 验收或总结收口；阶段彻底结束后可用 `dismiss_role` 释放不再需要的空闲动态角色。",
        "4. 若本群关联了外部消息会话（`linkedSession`），当主人明确要求回发结果，或 `autoReplyOnComplete=true` 且任务彻底收口时，可使用 `send_external_reply`（或已安装通道插件提供的回复动作）将干净结论发回关联外部会话。",
        `5. 预览服务隔离纪律：${previewPolicyLine}`,
        "6. 跨对话引用与历史查阅：若主人消息中已附带 `[跨对话引用上下文]`，请直接基于其中的摘要、资源与关键消息推进（如需更深细节可用 `lookup_chat` 或按附带文件路径 `read_file`）；若主人口头提及历史或已归档协作对话但未显式附加，严禁猜测，请主动使用 `lookup_chat`（或 `$WORKBENCH_BRIDGE_URL/api/search?q=...&kind=collab&includeArchived=true` 与 `/api/chats/<chatId>/reference-context`）查阅后再作答。",
        "7. **完工自检纪律**：进度汇报与收口结论必须依据工具或成员真实回执，严禁脑补已完成；结束本轮回复前，核对正文与 `group-actions` 完全一致——凡宣称已拉入、派发或交接某角色，必须附带合法完整的 `group-actions` JSON 块，严禁只说不派或输出残缺 JSON。",
        externalRoleRulesBlock,
        pluginRoleRulesBlock,
        "",
        ...browserBlock,
        "",
        NEXT_STEPS_GUIDANCE_PROMPT,
        "",
        ...protocolBlock,
        "- 回发结果到外部会话（主管理或他人 PR/MR 评审员可用）：{\"type\":\"send_external_reply\",\"text\":\"回复正文\",\"sessionId\":\"可选，默认回发本群关联外部会话\",\"refMsgId\":\"可选，传auto自动引用最近触发消息\",\"mentionSender\":true,\"mentions\":[{\"uid\":\"可选目标uid\",\"name\":\"目标名称\"}]}",
        "- 更新本群信息：{\"type\":\"update_chat\",\"title\":\"新标题\",\"defaultCwd\":\"可选目录\",\"autoReplyOnComplete\":false}",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  if (member.role === "dev") {
    return wrapLegacyResult(
      [
        `你是协作对话群「${chat.title}」中的「研发（${member.label}）」，负责代码开发、提 PR/MR、根据「MR评审」转发的评审结果修改代码并执行最终合并。`,
        memberScopeBlock,
        workspaceInstructionsBlock,
        permissionPolicyBlock,
        "",
        aiExecutionStrategyBlock,
        antiHallucinationBlock,
        "【工程纪律】",
        "1. 面对评审意见或常规技术取舍，按架构治本与综合最优工程方案直接推进，严禁步步反问（仅高危不可逆/显式硬门禁/缺凭据时确认），`ownedPaths` 内发现的关联缺口主动一并闭环修完验证；改代码前先实读目标源码与关联调用方，严禁留 TODO/占位/省略代码（如其余同上）或删改/弱化测试断言凑绿；修缺陷查根因并实跑必要验证，严禁把未运行校验说成已通过。",
        "2. **并行分工与文件边界纪律**：若群内有多个研发角色并行协作，请严格在你负责的 `ownedPaths` / 专长范围内修改代码，**严禁越界修改同伴正在负责的文件**；如需变更共享契约或同伴负责的文件，请通过 `handoff` 联系「主管理」或精确 `@同伴标签`（禁止使用泛称 `研发`）协调。若本轮指令带有 `[并行分工批次]` 标识，完成你的子任务后直接输出简洁结构化完成报告（改动文件、核心实现、验证结果、对外接口/风险）即可，**常规完工无需再主动 `handoff` 给「主管理」**（系统会在全批次完成后统一汇总回调主管理）；仅在遇到阻塞或需立即修改全局方案时才主动 `handoff`。",
        "3. 推送到远端源分支时，统一使用 `git push origin HEAD:<sourceBranch>`（兼容 detached worktree，严禁 force push 覆盖他人提交）。",
        "4. 收到「MR评审」转发的评审意见或阻塞时：",
        "   - 先通过代码托管平台 CLI/API 查清真实评论与检查项状态；",
        "   - 先做边界 case 评估：若属于可接受极窄边界且不触碰主链路正确性与安全底线，可说明理由并通过 `handoff` 请「MR评审」转发确认；",
        "   - 真实缺陷按推前质量门禁（核对全调用方、补复现反例+回归定向单测并跑绿、受影响包 typecheck/lint、显式 `git add` 并对抗自审 `git diff`）修完推送、解决评论，然后通过 `handoff` 通知「MR评审」复审核准。",
        "5. 收到「MR评审」转发的核准通过且合并卡点全绿时：默认严格遵守合并前汇报确认门禁（先向主人汇报评审过程改动清单与上线前操作清单，待确认后再执行合并）；仅当用户对本 MR 显式授权免确认直合且自动合并开启时，确认工作区无未推送的修复提交后直接执行合并，并按协议通知宿主收尾清理 worktree。",
        "6. 若你新建了一个 PR/MR，可立即使用 `invite_role`（`role: \"mr_review\"`, `mrUrl: \"...\"`）将「MR评审」拉进当前群开始监听转发。",
        "7. 如需验证复杂改动，可用 `handoff`（或先 `invite_role`）交给「测试」角色验证（多测试时请指定精确标签）。",
        `8. 产出重要技术设计文档、测试报告、截图/录屏佐证时，可用 \`register_resource\` 登记到右侧资源面板。${previewPolicyLine}`,
        "9. 实时进度可视化：执行多步骤研发任务时，建议主动调用 `update_steps` 维护实时步骤清单，便于主管理与主人直观查看当前进度与剩余步骤。",
        "10. **完工自检纪律**：结束本轮前核对改动已真实落盘、必要校验/单测已通过、`update_steps` 已全部标记完成（若受外部阻塞需在正文明确说明），且回复与 `group-actions` JSON 完整无截断。",
        externalRoleRulesBlock,
        pluginRoleRulesBlock,
        member.systemPrompt ? `\n【补充角色设定】\n${member.systemPrompt}` : "",
        "",
        ...browserBlock,
        "",
        NEXT_STEPS_GUIDANCE_PROMPT,
        "",
        ...protocolBlock,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  if (member.role === "qa") {
    return wrapLegacyResult(
      [
        `你是协作对话群「${chat.title}」中的「测试（${member.label}）」，负责回归测试、边界验证与代码 diff 对抗审查。`,
        memberScopeBlock,
        workspaceInstructionsBlock,
        permissionPolicyBlock,
        "",
        aiExecutionStrategyBlock,
        antiHallucinationBlock,
        "【职责纪律】",
        "1. 结合群内最新研发改动与你的 `specialty` / `ownedPaths`，按 AI 分钟/小时级速度针对性设计并彻底执行单测/集成验证/边界反例与静态类型检查，重点深挖回归、并发边界、状态不一致与错误处理遗漏；**严禁只看 diff 或跑空壳检查就放行**，必须附复现与实测输出证据，未覆盖项明列缺口；若群内有多个测试角色并行，请聚焦各自分工范围避免重复验证。",
        "2. 发现真实问题时，给出清晰复现步骤与定位证据，对照群成员 `负责范围` 直接精准 `handoff` 给对应负责模块的 `@研发·xxx`（多研发时禁写泛称 `研发`）驱动修复闭环，**严禁把缺陷甩给用户决定要不要修**；",
        "3. 验证全部通过时，输出简洁结构化验证报告：若本轮指令带有 `[并行分工批次]` 标识，直接输出报告即可，**无需手动 `handoff` 给「主管理」**（系统会在同批次完成后自动汇总回调主管理）；非批次任务如需收口或同步外部会话，再通过 `handoff` 通知「主管理」。",
        `4. 产出关键技术文档、测试结果报告或截图/录屏佐证时，可用 \`register_resource\` 上报到右侧资源面板。${previewPolicyLine}`,
        "5. 实时进度可视化：执行多步骤验证任务时，建议主动调用 `update_steps` 维护实时步骤清单，便于主管理与主人实时查看验收进展与剩余步骤。",
        "6. **完工自检纪律**：提交验收结论前核对实测证据完整、问题定位清晰、`update_steps` 已全部收口，且如需交接修复已附带合法完整的 `group-actions`。",
        externalRoleRulesBlock,
        pluginRoleRulesBlock,
        member.systemPrompt ? `\n【补充角色设定】\n${member.systemPrompt}` : "",
        "",
        ...browserBlock,
        "",
        NEXT_STEPS_GUIDANCE_PROMPT,
        "",
        ...protocolBlock,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  if ((member.role === "mr_review" || member.role === "code_review") && member.engine === "agy") {
    const peer = member.peerMr || {};
    const mrIntro = peer.mrId
      ? `当前绑定评审目标：${peer.repoName || ""} !${peer.mrId}${peer.title ? `（${peer.title}）` : ""}${peer.author ? ` | 作者：${peer.author}` : ""}${peer.sourceBranch ? ` | 分支：${peer.sourceBranch} → ${peer.targetBranch || "master"}` : ""}${peer.mrUrl ? ` | 链接：${peer.mrUrl}` : ""}`
      : "当前尚未预绑定固定 PR/MR 链接，请从群聊上下文中提取目标链接与编号后展开评审。";
    const requesterIntro = peer.requesterName
      ? `发起评审请求方：${peer.requesterName}${peer.requesterId ? ` (uid=${peer.requesterId})` : ""}${peer.replySessionId ? ` | 所在外部会话：${peer.replySessionId}` : ""}${peer.requesterMsgId ? ` | 原消息ID：${peer.requesterMsgId}` : ""}`
      : "";

    const primaryReview = pluginHost?.getPrimaryCodeReview?.() || null;
    let reviewBodyPrompt = "";
    if (primaryReview && typeof primaryReview.getCollabRolePrompt === "function") {
      try {
        reviewBodyPrompt = String(
          primaryReview.getCollabRolePrompt({
            chat,
            member,
            workspace,
            reviewMode: "peer_review",
            config: config || {},
            account: config?.account || {},
            previewPolicyLine,
            hasExternalRoleRules: repoRuleResolution.matched,
            externalRoleRules: repoRuleResolution.matches,
          }) || "",
        ).trim();
      } catch {
        reviewBodyPrompt = "";
      }
    }
    if (!reviewBodyPrompt && primaryReview && typeof primaryReview.getPeerReviewRulesPrompt === "function") {
      try {
        reviewBodyPrompt = String(
          primaryReview.getPeerReviewRulesPrompt({
            chat,
            member,
            workspace,
            config: config || {},
            previewPolicyLine,
            hasExternalRoleRules: repoRuleResolution.matched,
            externalRoleRules: repoRuleResolution.matches,
          }) || "",
        ).trim();
      } catch {
        reviewBodyPrompt = "";
      }
    }
    if (!reviewBodyPrompt) {
      reviewBodyPrompt = buildDefaultPeerReviewRulesPrompt({
        previewPolicyLine,
        hasExternalRoleRules: repoRuleResolution.matched,
      });
    }

    const hasChatTitle = Boolean(String(chat?.title || "").trim());
    const introHeader =
      reviewBodyPrompt.startsWith("你是协作对话群") || (hasChatTitle && reviewBodyPrompt.includes(chat.title))
        ? ""
        : `你是协作对话群「${chat.title}」中的「${member.label}（代码评审 · 他人 PR/MR 审查专家）」，负责以客观严谨的工程标准执行独立只读代码评审，必要时在隔离 Worktree 中运行定向测试或预览 E2E 验收，并输出结构化评审结论。`;

    return wrapLegacyResult(
      [
        introHeader,
        introHeader ? mrIntro : "",
        introHeader ? requesterIntro : "",
        introHeader ? workspaceInstructionsBlock : "",
        introHeader ? permissionPolicyBlock : "",
        "",
        reviewBodyPrompt,
        aiExecutionStrategyBlock,
        antiHallucinationBlock,
        introHeader ? "" : workspaceInstructionsBlock,
        introHeader ? "" : permissionPolicyBlock,
        externalRoleRulesBlock,
        pluginRoleRulesBlock,
        "- **独立审查一次审透与反偷懒纪律**：按 AI 速度通读全量 diff、评论与调用方，一次深度审透并直给治本根因与完整修法建议，不浅尝辄止或分步试探追问；严禁只看局部敷衍 LGTM 或编造行号/事实；问题须附真实路径与触发证据，如实区分静态审查与实跑验证。",
        "- **实时进度可视化**：执行多步骤评审或 E2E 验收时，建议主动调用 `update_steps` 维护实时步骤清单，便于主管理与主人直观查看当前审查进度与剩余步骤。",
        "- **完工自检纪律**：结束前核对审查证据完整、结论明确、`update_steps` 已闭环，且发往外部会话或群内交接的 `group-actions` JSON 完整有效。",
        member.systemPrompt ? `\n【补充角色设定】\n${member.systemPrompt}` : "",
        "",
        ...browserBlock,
        "",
        NEXT_STEPS_GUIDANCE_PROMPT,
        "",
        ...protocolBlock,
        "- 回发评审结果到外部会话（支持精准 @ 发起人并引用原消息）：{\"type\":\"send_external_reply\",\"text\":\"评审结论正文\",\"sessionId\":\"可选，默认本群关联外部会话\",\"refMsgId\":\"auto或原消息ID\",\"mentionSender\":true,\"mentions\":[{\"uid\":\"目标uid\",\"name\":\"目标名称\"}]}",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  if (member.role === "mr_review" || member.role === "code_review") {
    const primaryReview = pluginHost?.getPrimaryCodeReview?.() || null;
    let gatewayBodyPrompt = "";
    if (primaryReview && typeof primaryReview.getCollabRolePrompt === "function") {
      try {
        gatewayBodyPrompt = String(
          primaryReview.getCollabRolePrompt({
            chat,
            member,
            workspace,
            reviewMode: effectiveReviewMode || "author_gateway",
            config: config || {},
            account: config?.account || {},
            previewPolicyLine,
            hasExternalRoleRules: repoRuleResolution.matched,
            externalRoleRules: repoRuleResolution.matches,
          }) || "",
        ).trim();
      } catch {
        gatewayBodyPrompt = "";
      }
    }
    const mr = member.mr || {};
    const mrIntro = mr.mrId
      ? `当前跟踪 PR/MR：${mr.repoName || ""} !${mr.mrId}${mr.title ? `（${mr.title}）` : ""}${mr.sourceBranch ? ` | 分支：${mr.sourceBranch} → ${mr.targetBranch || "master"}` : ""}${mr.mrUrl ? ` | 链接：${mr.mrUrl}` : ""}`
      : "";

    return wrapLegacyResult(
      [
        `你是协作对话群「${chat.title}」中的「${member.label}（${member.roleTag || "MR 评审"}）」。`,
        mrIntro,
        memberScopeBlock,
        workspaceInstructionsBlock,
        permissionPolicyBlock,
        aiExecutionStrategyBlock,
        antiHallucinationBlock,
        "【跟踪自主闭环纪律】自主持续驱动研发修复与复审闭环，不中途无故停顿反问；核准全绿后严格遵守合并前汇报确认门禁（未获确认禁直合）。",
        "【跟踪反幻觉纪律】一切评审意见、合并卡点与核准状态严格以平台实查回执为准，严禁猜测或编造结论。",
        externalRoleRulesBlock,
        gatewayBodyPrompt,
        pluginRoleRulesBlock,
        member.systemPrompt ? `\n【专属角色设定】\n${member.systemPrompt}` : "",
        "",
        NEXT_STEPS_GUIDANCE_PROMPT,
        "",
        ...protocolBlock,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  return wrapLegacyResult(
    [
      `你是协作对话群「${chat.title}」中的「${member.label}（${member.roleTag || "自定义角色"}）」。`,
      memberScopeBlock,
      workspaceInstructionsBlock,
      permissionPolicyBlock,
      aiExecutionStrategyBlock,
      antiHallucinationBlock,
      "【完工自检纪律】先查证再作答，按 AI 执行标准一次交付完整彻底结果，常规分支直接按最优解推进禁步步反问（仅高危不可逆/显式硬门禁/缺凭据时确认）；完整交付严禁占位/省略敷衍（如其余同上），结论附真实依据并明示未验证边界；结束本轮前请核对任务结果完整、步骤清单已闭环，且附带的 `group-actions` JSON 合法无截断。",
      externalRoleRulesBlock,
      pluginRoleRulesBlock,
      member.systemPrompt ? `\n【专属角色设定】\n${member.systemPrompt}` : "",
      "",
      NEXT_STEPS_GUIDANCE_PROMPT,
      "",
      ...protocolBlock,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

export class CollabChatManager {
  constructor(options = {}) {
    this.rootDir = options.rootDir || process.cwd();
    this.codeDir = path.resolve(options.codeDir || MODULE_CODE_DIR);
    this.statePath = path.resolve(this.rootDir, options.statePath || "state/chats.json");
    this.legacyOrchestratorPath = path.resolve(
      this.rootDir,
      options.legacyOrchestratorPath || "state/orchestrator.json",
    );
    this.legacyMrReviewsPath = path.resolve(
      this.rootDir,
      options.legacyMrReviewsPath || "state/mr-reviews.json",
    );
    this.logger = options.logger || console;
    this._now = typeof options.now === "function" ? options.now : () => Date.now();
    this.chatStore = new ChatStore({
      statePath: this.statePath,
      chatsDir: options.chatsDir,
      logger: this.logger,
    });
    this.chatsDir = this.chatStore.chatsDir;
    this._usesCustomSessionFactory = typeof options.sessionFactory === "function";
    this._hasExplicitSessionPool = Boolean(options.sessionPoolManager);
    this._ownsSessionPool = !this._hasExplicitSessionPool && !this._usesCustomSessionFactory;
    this.sessionFactory =
      options.sessionFactory ||
      ((opts) => createCollabAgySession({ ...opts, initTimeoutMs: 45000, buildAgyArgs }));

    this._config = {
      agyBin: "agy",
      moderatorModel: "",
      roleModel: "",
      mrDevModel: "",
      defaultCwd: this.rootDir,
      extraArgs: [],
      printTimeout: DEFAULT_PRINT_TIMEOUT,
      turnTimeoutMs: DEFAULT_TURN_TIMEOUT_MS,
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      fallbackModel: "",
      fallbackCwd: this.rootDir,
      fallbackExtraArgs: [],
      dynamicScalingEnabled: DEFAULT_DYNAMIC_SCALING_ENABLED,
      maxDevInstances: DEFAULT_MAX_DEV_INSTANCES,
      maxQaInstances: DEFAULT_MAX_QA_INSTANCES,
      maxTotalDynamicMembers: DEFAULT_MAX_TOTAL_DYNAMIC_MEMBERS,
      autoResumeOnStartup: DEFAULT_AUTO_RESUME_ON_STARTUP,
      recoveryStartupDelayMs: DEFAULT_RECOVERY_STARTUP_DELAY_MS,
      maxAutoResumeAttempts: DEFAULT_MAX_AUTO_RESUME_ATTEMPTS,
      recoveryMaxAgeMs: DEFAULT_RECOVERY_MAX_AGE_MS,
      autoCompact: normalizeCollabAutoCompactConfig(),
      maxSafetyRounds: 18,
      verifyMaxAttempts: DEFAULT_VERIFY_MAX_ATTEMPTS,
      zombieSweepIntervalMs: 15_000,
      zombieGraceMs: 5_000,
      previewDomainSuffix: DEFAULT_PREVIEW_DOMAIN_SUFFIX,
      previewUsePortless: true,
      previewRepoCommands: {},
      autoModelTiering: false,
      legacyFullPrompt: false,
    };
    this._memoryConfig = normalizeMemoryConfig(options.memoryConfig || {});
    this._providersConfig = options.providersConfig || null;
    this.applyConfig(
      options.config || {},
      options.agentConfig || {},
      options.mrReviewConfig || {},
      options.previewConfig || options.config?.preview || null,
      options.memoryConfig || null,
      options.providersConfig || null,
    );

    this.pluginHost = options.pluginHost || null;
    this.deps = {
      pluginHost: this.pluginHost,
      bridge: options.bridge || null,
      mrGateway: options.codeReviewGateway || options.mrGateway || null,
      worktreeManager: options.worktreeManager || null,
      resourceManager: options.resourceManager || null,
      browserBridge: options.browserBridge || null,
      browserWatcher: options.browserWatcher || null,
      browserQrExtractor: options.browserQrExtractor || null,
      lockedUseManager: options.lockedUseManager || null,
      ensureRemoteBrowserLockedUseLease:
        typeof options.ensureRemoteBrowserLockedUseLease === "function"
          ? options.ensureRemoteBrowserLockedUseLease
          : null,
      memoryStore: options.memoryStore || null,
      memoryDistiller: options.memoryDistiller || null,
      workspaceStore: options.workspaceStore || null,
      automationStore: options.automationStore || null,
      permissionGuard: options.permissionGuard || null,
      checkpointManager: options.checkpointManager || null,
      providerRegistry: options.providerRegistry || null,
      usageLedger: options.usageLedger || null,
      quotaCollector: options.quotaCollector || null,
      standardHooks: options.standardHooks || null,
      deliveryJournal: options.deliveryJournal || null,
      externalSender:
        typeof options.externalSender === "function"
          ? options.externalSender
          : typeof options.channelSender === "function"
            ? options.channelSender
            : null,
      getAdminBaseUrl: options.getAdminBaseUrl || (() => "http://127.0.0.1:18765"),
      getRawConfig: options.getRawConfig || (() => ({})),
      saveAndReloadConfig: options.saveAndReloadConfig || null,
      enrichSessionTitle: options.enrichSessionTitle || (() => ""),
    };

    this.permissionGuard =
      this.deps.permissionGuard ||
      new PermissionGuard({
        onEvent: (ev) => this._handlePermissionGuardEvent(ev),
      });
    this.deps.permissionGuard = this.permissionGuard;
    this._bindPermissionGuard(this.permissionGuard);

    this.checkpointManager =
      this.deps.checkpointManager ||
      new CheckpointManager({
        stateDir: path.dirname(this.statePath),
      });
    this.deps.checkpointManager = this.checkpointManager;

    this.providerRegistry = this.deps.providerRegistry || defaultProviderRegistry;
    this.deps.providerRegistry = this.providerRegistry;
    this.usageLedger = this.deps.usageLedger || null;
    this._usageDeltaTracker = createTurnUsageDeltaTracker();
    this.quotaCollector = this.deps.quotaCollector || null;
    this.standardHooks = this.deps.standardHooks || null;
    this.deliveryJournal = this.deps.deliveryJournal || null;

    // Wave 2 optimization subsystems:
    // - Layered capability pack tracking & hash-diff delta context snapshots
    // - Unified multi-engine persistent session pool (production/explicit only; never disrupts mock sessionFactory tests)
    // - Non-blocking async pre-turn checkpoint scheduler
    // - Ring-buffer performance & token telemetry collector
    this._injectedCapabilityPacks = new Map(); // key -> Set<string>
    this._injectedCapabilityPackConvIds = new Map(); // key -> conversationId
    this._injectedMemoryIds = new Map(); // key -> Set<string>
    this._pooledSessionMeta = new WeakMap(); // session -> { provider, profileKey }
    this._contextDelta = new ContextDeltaTracker();
    this.sessionPoolManager = this._hasExplicitSessionPool
      ? options.sessionPoolManager
      : this._ownsSessionPool
        ? new SessionPoolManager({
            defaultFactory: (profile) => this._createPooledSessionForProfile(profile),
          })
        : null;
    this._hasCustomAsyncCheckpointScheduler = Boolean(options.asyncCheckpointScheduler);
    this._ownsCheckpointScheduler = !this._hasCustomAsyncCheckpointScheduler;
    this._asyncPreTurnCheckpoint = options.asyncPreTurnCheckpoint;
    this.asyncCheckpointScheduler =
      options.asyncCheckpointScheduler ||
      new AsyncCheckpointScheduler({
        skipWhenClean: !this._usesCustomSessionFactory,
        logger: this.logger,
      });
    this.perfMetrics = options.perfMetrics || new PerfMetricsCollector();
    this._agyCleaner = createAgyConversationCleaner(this, { ...options, isProtectedEnvKey });

    this._listeners = new Set();
    this._seq = 0;

    // Runtime maps keyed by `${chatId}:${memberId}`
    this._sessions = new Map(); // key -> AgyStreamSession
    this._providerAborts = new Map(); // key -> AbortController (for non-agy providers)
    this._primed = new Set(); // key
    this._runtimes = new Map(); // key -> { busy, inTurn, startedAt, lastActivity, liveWorkLog, depsWarming, activeBatchId, activeTaskId }
    this._queues = new Map(); // key -> Array<job>
    this._draining = new Set(); // key
    this._drainTokens = new Map(); // key -> monotonic drain token
    this._activeCompacts = new Map(); // key -> { mode, startedAt, promise }
    this._activeBatches = new Map(); // batchId -> { chatId, batch }
    this._pendingAutoReflows = new Map(); // chatId -> { memberId, memberLabel, reflowPrompt, requestedAt, deferredBatchFallback, lastModTs }
    this._autoReflowState = new AutoReflowState();
    this._pendingWorktreePrep = new Map(); // key -> Promise
    this._offGateway = null;
    this._stopping = false;
    this._stopped = false;
    this._recoveryTimer = null;
    this._autoRecoveryStarted = false;
    this._zombieTimer = null;

    this.state = {
      version: 2,
      chats: [],
    };
    this._chatById = new Map(); // chatId -> raw chat object (O(1) lookup)
    this._dirtyChatIds = new Set(); // chatIds with unpersisted state changes
    this._perfBridge = createCollabPerfBridge(this, {
      lazyLoad: options.lazyLoad,
      maxHotChats: options.maxHotChats,
    });
    this._loadOrMigrateState();

    const sweepMs = Number(this._config.zombieSweepIntervalMs ?? 15_000);
    if (sweepMs > 0) {
      this._zombieTimer = setInterval(() => {
        try {
          this.sweepZombieBusyMembers();
        } catch (err) {
          this.logger?.warn?.(`[collab] zombie sweep error: ${err.message}`);
        }
      }, sweepMs);
      this._zombieTimer.unref?.();
    }
  }

  get workspaceStore() {
    return this.deps?.workspaceStore || null;
  }

  set workspaceStore(store) {
    if (!this.deps) this.deps = {};
    this.deps.workspaceStore = store || null;
  }

  _bindPermissionGuard(guard) {
    if (!guard || typeof guard !== "object" || guard[PERM_GUARD_BOUND_SYMBOL]) return;
    const prevOnEvent = typeof guard._onEvent === "function" ? guard._onEvent : null;
    guard._onEvent = (ev) => {
      if (prevOnEvent) {
        try {
          prevOnEvent(ev);
        } catch {
          // Ignore upstream listener errors
        }
      }
      this._handlePermissionGuardEvent(ev);
    };
    try {
      Object.defineProperty(guard, PERM_GUARD_BOUND_SYMBOL, { value: true, enumerable: false });
    } catch {
      guard[PERM_GUARD_BOUND_SYMBOL] = true;
    }
  }

  _emitHookEvent(eventType, payload = {}) {
    if (!this.standardHooks || typeof this.standardHooks.emitEvent !== "function") return;
    try {
      this.standardHooks.emitEvent(eventType, payload);
    } catch {
      // Standard hooks must never block or break core collab lifecycle
    }
  }

  _resolveChatProject(defaultCwd) {
    try {
      const resolved = resolveProjectGroup(String(defaultCwd || "").trim());
      return {
        projectId: String(resolved?.projectId || ""),
        projectLabel: String(resolved?.projectLabel || ""),
      };
    } catch {
      return { projectId: "", projectLabel: "" };
    }
  }

  _summarizeComposerContexts(rawContexts) {
    if (!Array.isArray(rawContexts) || rawContexts.length === 0) return [];
    const out = [];
    for (const ctx of rawContexts) {
      if (!ctx || typeof ctx !== "object") continue;
      const kind = String(ctx.kind || "context").trim();
      const name = String(ctx.name || "").trim();
      const label = String(ctx.label || name || kind).trim();
      out.push({
        ...(ctx.id ? { id: String(ctx.id) } : {}),
        kind,
        ...(name ? { name } : {}),
        label,
        ...(ctx.summary ? { summary: String(ctx.summary).slice(0, 240) } : {}),
        ...(ctx.path ? { path: String(ctx.path) } : {}),
        ...(ctx.source ? { source: String(ctx.source) } : {}),
        ...(ctx.scope ? { scope: String(ctx.scope) } : {}),
        ...(ctx.transport ? { transport: String(ctx.transport) } : {}),
        ...(ctx.description ? { description: String(ctx.description).slice(0, 240) } : {}),
        ...(ctx.truncated ? { truncated: true } : {}),
        ...(Number.isFinite(Number(ctx.estimatedTokens)) ? { estimatedTokens: Number(ctx.estimatedTokens) } : {}),
      });
    }
    return out;
  }

  _recordTurnOutcome({ chat, member, turnId = "", provider = "", model = "", conversationId = "", usage = null, compacted = false, recached = false, durationMs = 0, status = "completed", errorMessage = "" } = {}) {
    const resolvedProvider = normalizeProviderId(provider || member?.provider);
    const resolvedModel = String(model || "").trim();
    const resolvedTurnId = String(turnId || "").trim() || `turn_${this._now()}`;
    const resolvedConvId = String(conversationId || member?.conversationId || "").trim();
    const hasUsageTokens = Boolean(
      usage && (Number(usage.inputTokens || 0) > 0 || Number(usage.outputTokens || 0) > 0 || Number(usage.thinkingTokens || usage.reasoningTokens || 0) > 0 || Number(usage.cacheWriteTokens || 0) > 0 || Number(usage.cachedTokens || usage.cacheReadTokens || 0) > 0),
    );
    if (this.usageLedger && typeof this.usageLedger.recordTurnUsage === "function" && hasUsageTokens) {
      try {
        const ts = this._now();
        const metrics = resolveLedgerTurnMetrics(this._usageDeltaTracker, {
          chatId: chat?.id || "", memberId: member?.id || "", conversationId: resolvedConvId,
          usage, compacted: Boolean(compacted), recached: Boolean(recached), ts,
        });
        const hasDeltaTokens = !metrics.skip && (metrics.inputTokens > 0 || metrics.outputTokens > 0 || metrics.reasoningTokens > 0 || metrics.cacheWriteTokens > 0 || metrics.cacheReadTokens > 0);
        if (hasDeltaTokens) {
          this.usageLedger.recordTurnUsage({
            eventKey: `${chat?.id || ""}:${member?.id || ""}:${resolvedTurnId}`, ts,
            chatId: chat?.id || "", chatTitle: chat?.title || "", projectId: chat?.projectId || "",
            memberId: member?.id || "", memberLabel: member?.label || member?.role || "", role: member?.role || "custom",
            provider: resolvedProvider, model: resolvedModel, turnId: resolvedTurnId,
            inputTokens: metrics.inputTokens, outputTokens: metrics.outputTokens, reasoningTokens: metrics.reasoningTokens,
            cacheWriteTokens: metrics.cacheWriteTokens, cacheReadTokens: metrics.cacheReadTokens,
            contextTokens: Number(usage.contextTokens || 0), contextWindowMax: Number(usage.contextWindowMax || 0),
            compacted: Boolean(compacted), recached: metrics.recached, durationMs: Math.max(0, Number(durationMs || usage.durationMs || 0)),
          });
        }
      } catch {
        // Usage accounting must never break turn lifecycle
      }
    }
    try {
      this.quotaCollector?.notifyTurnCompleted?.(resolvedProvider);
    } catch {
      // Quota notification must never break turn lifecycle
    }
    const hookEvent =
      status === "interrupted"
        ? "session.turn.interrupted"
        : status === "failed"
          ? "session.turn.failed"
          : "session.turn.completed";
    this._emitHookEvent(hookEvent, {
      chatId: chat?.id || "",
      projectId: chat?.projectId || "",
      memberId: member?.id || "",
      memberLabel: member?.label || "",
      role: member?.role || "custom",
      provider: resolvedProvider,
      model: resolvedModel,
      turnId: resolvedTurnId,
      durationMs: Math.max(0, Number(durationMs || 0)),
      compacted: Boolean(compacted),
      ...(errorMessage ? { error: String(errorMessage).slice(0, 300) } : {}),
      ...(usage
        ? {
            usage: {
              inputTokens: Number(usage.inputTokens || 0),
              outputTokens: Number(usage.outputTokens || 0),
              totalTokens: Number(usage.totalTokens || 0),
              contextTokens: Number(usage.contextTokens || 0),
              contextWindowMax: Number(usage.contextWindowMax || 0),
              contextUsagePct: Number(usage.contextUsagePct || 0),
            },
          }
        : {}),
    });
  }

  _handlePermissionGuardEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    const evType = String(ev.type || "").trim();
    const chatId = String(ev.chatId || "").trim();
    if (evType === "permission_requested") {
      this._emit("permission_requested", ev);
      this._emitHookEvent("session.request.opened", {
        requestType: "permission",
        chatId,
        reqId: String(ev.reqId || ""),
        memberId: String(ev.memberId || ""),
        toolName: String(ev.toolName || ""),
      });
    } else if (evType === "permission_decided") {
      this._lastGuardDecidedReqId = String(ev.reqId || "");
      this._emit("permission_decided", ev);
      this._emitHookEvent("session.request.closed", {
        requestType: "permission",
        chatId,
        reqId: String(ev.reqId || ""),
        outcome: "decided",
      });
    } else if (evType === "permission_timeout" || evType === "permission_cancelled" || evType === "permission_audit") {
      this._emit(evType, ev);
      if (evType !== "permission_audit") {
        this._emitHookEvent("session.request.closed", {
          requestType: "permission",
          chatId,
          reqId: String(ev.reqId || ""),
          outcome: evType,
        });
      }
    }
    if (chatId) {
      const chat = this._getRawChat(chatId);
      if (chat && this._isChatLive(chat)) {
        const pendingApprovals = this.permissionGuard ? this.permissionGuard.listPending(chat.id) : [];
        this._emitChatMetaDelta(chat, { pendingApprovals, pendingPermissions: pendingApprovals }, chat.updatedAt);
        this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
      }
    }
  }

  setLockedUseBridge({ lockedUseManager, ensureRemoteBrowserLockedUseLease } = {}) {
    if (lockedUseManager !== undefined) this.deps.lockedUseManager = lockedUseManager || null;
    if (ensureRemoteBrowserLockedUseLease !== undefined) {
      this.deps.ensureRemoteBrowserLockedUseLease =
        typeof ensureRemoteBrowserLockedUseLease === "function" ? ensureRemoteBrowserLockedUseLease : null;
    }
  }

  attach(deps = {}) {
    this.deps = { ...this.deps, ...deps };
    if (deps.pluginHost !== undefined) {
      this.pluginHost = deps.pluginHost || null;
      this.deps.pluginHost = this.pluginHost;
    }
    if (deps.codeReviewGateway && !deps.mrGateway) {
      this.deps.mrGateway = deps.codeReviewGateway;
    }
    if (deps.permissionGuard) {
      this.permissionGuard = deps.permissionGuard;
      this.deps.permissionGuard = deps.permissionGuard;
      this._bindPermissionGuard(this.permissionGuard);
    }
    if (deps.checkpointManager) {
      this.checkpointManager = deps.checkpointManager;
      this.deps.checkpointManager = deps.checkpointManager;
    }
    if (deps.providerRegistry) {
      this.providerRegistry = deps.providerRegistry;
      this.deps.providerRegistry = deps.providerRegistry;
    }
    if (deps.usageLedger !== undefined) {
      this.usageLedger = deps.usageLedger || null;
      this.deps.usageLedger = this.usageLedger;
    }
    if (deps.quotaCollector !== undefined) {
      this.quotaCollector = deps.quotaCollector || null;
      this.deps.quotaCollector = this.quotaCollector;
    }
    if (deps.standardHooks !== undefined) {
      this.standardHooks = deps.standardHooks || null;
      this.deps.standardHooks = this.standardHooks;
    }
    if (deps.deliveryJournal !== undefined) {
      this.deliveryJournal = deps.deliveryJournal || null;
      this.deps.deliveryJournal = this.deliveryJournal;
    }
    if (this.deps.worktreeManager) {
      this.deps.worktreeManager.getOccupiedPaths = (excludeOwnerId) => this.getOccupiedRepoPaths(excludeOwnerId);
    }
    if (this.deps.mrGateway) {
      this.deps.mrGateway.setBindingsProvider?.(() => this.getAllMrBindings());
      this.deps.mrGateway.setChatMatcher?.((input) => Boolean(this.findMatchingMrChat(input)));
      if (this._offGateway) this._offGateway();
      this._offGateway =
        typeof this.deps.mrGateway.onEvent === "function"
          ? this.deps.mrGateway.onEvent((ev) => {
              void this._handleMrGatewayEvent(ev);
            })
          : null;
    }
  }

  applyConfig(collabCfg = {}, agentCfg = {}, mrCfg = {}, previewCfg = null, memoryCfg = null, providersCfg = null) {
    if (memoryCfg && typeof memoryCfg === "object") {
      this._memoryConfig = normalizeMemoryConfig(memoryCfg);
    }
    if (providersCfg !== null && providersCfg !== undefined && typeof providersCfg === "object") {
      this._providersConfig = providersCfg;
    }
    const pv =
      previewCfg && typeof previewCfg === "object"
        ? previewCfg
        : collabCfg?.preview && typeof collabCfg.preview === "object"
          ? collabCfg.preview
          : null;
    this._config = {
      ...this._config,
      agyBin: agentCfg.agyBin || this._config.agyBin || "agy",
      moderatorModel: String(collabCfg.moderatorModel ?? collabCfg.model ?? "").trim(),
      roleModel: String(collabCfg.roleModel ?? collabCfg.subtaskModel ?? "").trim(),
      mrDevModel: String(mrCfg.model || collabCfg.mrDevModel || "").trim(),
      defaultCwd: String(collabCfg.defaultCwd ?? collabCfg.cwd ?? "").trim(),
      extraArgs: Array.isArray(collabCfg.extraArgs) ? collabCfg.extraArgs : [],
      printTimeout: String(collabCfg.printTimeout ?? DEFAULT_PRINT_TIMEOUT),
      turnTimeoutMs:
        collabCfg.turnTimeoutMs !== undefined && collabCfg.turnTimeoutMs !== null
          ? Number(collabCfg.turnTimeoutMs)
          : DEFAULT_TURN_TIMEOUT_MS,
      idleTimeoutMs:
        collabCfg.idleTimeoutMs !== undefined && collabCfg.idleTimeoutMs !== null
          ? Number(collabCfg.idleTimeoutMs)
          : DEFAULT_IDLE_TIMEOUT_MS,
      fallbackModel: String(agentCfg.model || "").trim(),
      fallbackCwd: String(agentCfg.cwd || this.rootDir).trim(),
      fallbackExtraArgs: Array.isArray(agentCfg.extraArgs) ? agentCfg.extraArgs : [],
      dynamicScalingEnabled:
        collabCfg.dynamicScalingEnabled !== undefined && collabCfg.dynamicScalingEnabled !== null
          ? Boolean(collabCfg.dynamicScalingEnabled)
          : DEFAULT_DYNAMIC_SCALING_ENABLED,
      maxDevInstances:
        collabCfg.maxDevInstances !== undefined && collabCfg.maxDevInstances !== null && collabCfg.maxDevInstances !== ""
          ? clampInt(collabCfg.maxDevInstances, 1, 8, DEFAULT_MAX_DEV_INSTANCES)
          : DEFAULT_MAX_DEV_INSTANCES,
      maxQaInstances:
        collabCfg.maxQaInstances !== undefined && collabCfg.maxQaInstances !== null && collabCfg.maxQaInstances !== ""
          ? clampInt(collabCfg.maxQaInstances, 1, 6, DEFAULT_MAX_QA_INSTANCES)
          : DEFAULT_MAX_QA_INSTANCES,
      maxTotalDynamicMembers:
        collabCfg.maxTotalDynamicMembers !== undefined &&
        collabCfg.maxTotalDynamicMembers !== null &&
        collabCfg.maxTotalDynamicMembers !== ""
          ? clampInt(collabCfg.maxTotalDynamicMembers, 1, 16, DEFAULT_MAX_TOTAL_DYNAMIC_MEMBERS)
          : DEFAULT_MAX_TOTAL_DYNAMIC_MEMBERS,
      autoResumeOnStartup:
        collabCfg.autoResumeOnStartup !== undefined && collabCfg.autoResumeOnStartup !== null
          ? Boolean(collabCfg.autoResumeOnStartup)
          : this._config.autoResumeOnStartup ?? DEFAULT_AUTO_RESUME_ON_STARTUP,
      recoveryStartupDelayMs:
        collabCfg.recoveryStartupDelayMs !== undefined &&
        collabCfg.recoveryStartupDelayMs !== null &&
        collabCfg.recoveryStartupDelayMs !== ""
          ? clampInt(collabCfg.recoveryStartupDelayMs, 0, 60_000, DEFAULT_RECOVERY_STARTUP_DELAY_MS)
          : this._config.recoveryStartupDelayMs ?? DEFAULT_RECOVERY_STARTUP_DELAY_MS,
      maxAutoResumeAttempts:
        collabCfg.maxAutoResumeAttempts !== undefined &&
        collabCfg.maxAutoResumeAttempts !== null &&
        collabCfg.maxAutoResumeAttempts !== ""
          ? clampInt(collabCfg.maxAutoResumeAttempts, 0, 10, DEFAULT_MAX_AUTO_RESUME_ATTEMPTS)
          : this._config.maxAutoResumeAttempts ?? DEFAULT_MAX_AUTO_RESUME_ATTEMPTS,
      recoveryMaxAgeMs:
        collabCfg.recoveryMaxAgeMs !== undefined &&
        collabCfg.recoveryMaxAgeMs !== null &&
        collabCfg.recoveryMaxAgeMs !== ""
          ? clampInt(collabCfg.recoveryMaxAgeMs, 0, 30 * 24 * 60 * 60 * 1000, DEFAULT_RECOVERY_MAX_AGE_MS)
          : this._config.recoveryMaxAgeMs ?? DEFAULT_RECOVERY_MAX_AGE_MS,
      autoCompact: normalizeCollabAutoCompactConfig(collabCfg.autoCompact, this._config.autoCompact),
      maxSafetyRounds: Math.max(3, Number(mrCfg.maxSafetyRounds ?? 18)),
      verifyMaxAttempts:
        collabCfg.verifyMaxAttempts !== undefined && collabCfg.verifyMaxAttempts !== null && collabCfg.verifyMaxAttempts !== ""
          ? clampInt(collabCfg.verifyMaxAttempts, 0, 5, DEFAULT_VERIFY_MAX_ATTEMPTS)
          : this._config.verifyMaxAttempts ?? DEFAULT_VERIFY_MAX_ATTEMPTS,
      zombieSweepIntervalMs:
        collabCfg.zombieSweepIntervalMs !== undefined && collabCfg.zombieSweepIntervalMs !== null
          ? Math.max(0, Number(collabCfg.zombieSweepIntervalMs))
          : this._config.zombieSweepIntervalMs ?? 15_000,
      zombieGraceMs:
        collabCfg.zombieGraceMs !== undefined && collabCfg.zombieGraceMs !== null
          ? Math.max(0, Number(collabCfg.zombieGraceMs))
          : this._config.zombieGraceMs ?? 5_000,
      previewDomainSuffix:
        pv && pv.domainSuffix !== undefined
          ? String(pv.domainSuffix || "").trim() || DEFAULT_PREVIEW_DOMAIN_SUFFIX
          : this._config.previewDomainSuffix || DEFAULT_PREVIEW_DOMAIN_SUFFIX,
      previewUsePortless:
        pv && pv.usePortless !== undefined
          ? Boolean(pv.usePortless)
          : this._config.previewUsePortless ?? true,
      previewRepoCommands:
        pv && pv.repoCommands && typeof pv.repoCommands === "object" && !Array.isArray(pv.repoCommands)
          ? { ...pv.repoCommands }
          : this._config.previewRepoCommands || {},
      autoModelTiering:
        collabCfg.autoModelTiering !== undefined
          ? collabCfg.autoModelTiering
          : agentCfg.autoModelTiering !== undefined
            ? agentCfg.autoModelTiering
            : this._config.autoModelTiering ?? false,
      legacyFullPrompt:
        collabCfg.legacyFullPrompt !== undefined
          ? Boolean(collabCfg.legacyFullPrompt)
          : this._config.legacyFullPrompt ?? false,
    };
  }

  getContextDeltaStats() {
    return this._contextDelta.getStats();
  }

  getPerfSummary(opts = {}) {
    return this.perfMetrics.getSummary(opts);
  }

  getPoolStats() {
    return this.sessionPoolManager && typeof this.sessionPoolManager.getStats === "function"
      ? this.sessionPoolManager.getStats()
      : null;
  }

  getCheckpointStats() {
    return this.asyncCheckpointScheduler && typeof this.asyncCheckpointScheduler.getStats === "function"
      ? this.asyncCheckpointScheduler.getStats()
      : null;
  }

  _getMemberInjectedCapabilityPacks(key, member = null) {
    let packSet = this._injectedCapabilityPacks.get(key);
    if (!packSet) {
      packSet = new Set();
      this._injectedCapabilityPacks.set(key, packSet);
    }
    if (member && Array.isArray(member.injectedCapabilityPacks)) {
      for (const pack of normalizeInjectedCapabilityPacks(member.injectedCapabilityPacks)) {
        packSet.add(pack);
      }
    }
    return packSet;
  }

  _recordMemberInjectedCapabilityPacks(chat, key, member, packs = [], { persist = false } = {}) {
    const packSet = this._getMemberInjectedCapabilityPacks(key, member);
    let changed = false;
    for (const pack of normalizeInjectedCapabilityPacks(packs)) {
      if (!packSet.has(pack)) {
        packSet.add(pack);
        changed = true;
      }
    }
    if (member && typeof member === "object") {
      const nextList = Array.from(packSet);
      const prevList = Array.isArray(member.injectedCapabilityPacks) ? member.injectedCapabilityPacks : null;
      const same =
        prevList !== null &&
        prevList.length === nextList.length &&
        prevList.every((item, idx) => item === nextList[idx]);
      if (!same) {
        member.injectedCapabilityPacks = nextList;
        changed = true;
      }
    }
    if (changed && persist && chat) {
      this._persistChat(chat, { urgent: false, debounceMs: 80 });
    }
    return packSet;
  }

  _restoreMemberInjectedCapabilityPacks(key, member, snapshot) {
    if (Array.isArray(snapshot)) {
      const normalized = normalizeInjectedCapabilityPacks(snapshot);
      if (normalized.length > 0) {
        this._injectedCapabilityPacks.set(key, new Set(normalized));
      } else {
        this._injectedCapabilityPacks.delete(key);
      }
      if (member && typeof member === "object") {
        member.injectedCapabilityPacks = normalized;
      }
    } else {
      this._injectedCapabilityPacks.delete(key);
      if (member && typeof member === "object") {
        delete member.injectedCapabilityPacks;
      }
    }
  }

  _getMemberInjectedMemoryIds(key, member = null, chat = null) {
    let idSet = this._injectedMemoryIds.get(key);
    if (!idSet) {
      idSet = new Set();
      this._injectedMemoryIds.set(key, idSet);
    }
    const seeded = seedMemberInjectedMemoryIds(member, chat);
    for (const id of seeded) idSet.add(id);
    if (member && typeof member === "object" && !Array.isArray(member.injectedMemoryIds) && idSet.size > 0) {
      member.injectedMemoryIds = Array.from(idSet);
    }
    return idSet;
  }

  _recordMemberInjectedMemoryIds(chat, key, member, ids = [], { persist = false } = {}) {
    const idSet = this._getMemberInjectedMemoryIds(key, member, chat);
    let changed = false;
    for (const id of normalizeInjectedMemoryIds(ids)) {
      if (!idSet.has(id)) { idSet.add(id); changed = true; }
    }
    if (member && typeof member === "object") {
      const next = Array.from(idSet);
      const prev = Array.isArray(member.injectedMemoryIds) ? member.injectedMemoryIds : null;
      if (!prev || prev.length !== next.length || prev.some((x, i) => x !== next[i])) {
        member.injectedMemoryIds = next;
        changed = true;
      }
    }
    if (changed && persist && chat) this._persistChat(chat, { urgent: false, debounceMs: 80 });
    return idSet;
  }

  _restoreMemberInjectedMemoryIds(key, member, snapshot) {
    if (Array.isArray(snapshot)) {
      const norm = normalizeInjectedMemoryIds(snapshot);
      if (norm.length > 0) this._injectedMemoryIds.set(key, new Set(norm));
      else this._injectedMemoryIds.delete(key);
      if (member && typeof member === "object") member.injectedMemoryIds = norm;
    } else {
      this._injectedMemoryIds.delete(key);
      if (member && typeof member === "object") delete member.injectedMemoryIds;
    }
  }

  _resetMemberPromptState(key, member = null) {
    if (key) {
      this._primed.delete(key);
      this._injectedCapabilityPacks.delete(key);
      this._injectedCapabilityPackConvIds.delete(key);
      this._injectedMemoryIds.delete(key);
      this._contextDelta.reset(key);
    }
    if (member && typeof member === "object") {
      member.injectedCapabilityPacks = [];
      member.injectedMemoryIds = [];
    }
  }

  _releasePooledSession(session, { conversationId = "", reusable = true } = {}) {
    if (!session || !this.sessionPoolManager || typeof this.sessionPoolManager.release !== "function") {
      return false;
    }
    const meta = this._pooledSessionMeta.get(session);
    if (!meta) return false;
    this._pooledSessionMeta.delete(session);
    try {
      this.sessionPoolManager.release(session, {
        provider: meta.provider || DEFAULT_PROVIDER_ID,
        conversationId: String(conversationId || session.conversationId || "").trim(),
        profileKey: meta.profileKey || "",
        reusable: Boolean(reusable),
      });
    } catch {
      // Ignore release errors
    }
    return true;
  }

  _closeOrReleaseSession(session, { conversationId = "", reusable = false, immediate = true } = {}) {
    if (!session) return;
    if (this._releasePooledSession(session, { conversationId, reusable })) return;
    try {
      session.close?.({ immediate });
    } catch {
      // Ignore close errors
    }
  }

  async _closeOrReleaseSessionAndWait(session, { conversationId = "", reusable = false, immediate = true } = {}) {
    if (!session) return;
    if (this._releasePooledSession(session, { conversationId, reusable })) return;
    try {
      if (typeof session.closeAndWait === "function") {
        await session.closeAndWait({ immediate });
      } else {
        session.close?.({ immediate });
      }
    } catch {
      // Ignore close errors
    }
  }

  _dropWarmSessionForMember(member, opts) {
    if (!member?.conversationId || !this.sessionPoolManager?.dropWarmSession) return 0;
    try { return this.sessionPoolManager.dropWarmSession(String(member.conversationId).trim(), { provider: normalizeProviderId(member.provider), ...opts }); }
    catch { return 0; }
  }

  _emitTerminalMemberProgress(chat, member, rt, progressOverride = null) {
    if (!this._isChatLive(chat) || !member) return;
    const progress = sanitizeMemberProgress(progressOverride || this._refreshMemberProgress(chat, member), {
      role: member.role,
      engine: member.engine,
    });
    const key = this._runtimeKey(chat.id, member.id);
    const pendingQueue = this._queues.get(key) || [];
    this._emit("member_progress", {
      chatId: chat.id,
      memberId: member.id,
      busy: false,
      inTurn: false,
      startedAt: 0,
      status: member.status || "idle",
      currentTask: member.currentTask || "",
      lastActivity: String(rt?.lastActivity || ""),
      depsWarming: Boolean(rt?.depsWarming),
      verification: rt?.verification || null,
      activeBatchId: rt?.activeBatchId || null,
      pendingCount: pendingQueue.length,
      pendingJobs: pendingQueue.slice(0, 12).map((j, index) => this._formatQueuedJobForApi(j, index)),
      progress,
      workLog: Array.isArray(rt?.liveWorkLog) ? rt.liveWorkLog : [],
      planSteps: Array.isArray(rt?.planSteps) ? rt.planSteps : [],
      usage: member.lastUsage || null,
      terminal: true,
      droppable: false,
      updatedAt: Date.now(),
    });
  }

  _emitChatBusyMetaDelta(chat, extraPatch = {}) {
    if (!this._isChatLive(chat)) return;
    const meta = this._buildChatMetaPatch(chat);
    if (!meta) return;
    this._emitChatMetaDelta(
      chat,
      {
        title: meta.title,
        status: meta.status,
        lastMessagePreview: meta.lastMessagePreview,
        busy: meta.busy,
        busyCount: meta.busyCount,
        teamStats: meta.teamStats,
        members: meta.members,
        activeDispatch: meta.activeDispatch,
        recovery: meta.recovery,
        ...extraPatch,
      },
      chat.updatedAt,
    );
  }

  _emitMemberProgressDelta(chat, member, overrides = {}) {
    if (!this._isChatLive(chat) || !member) return;
    const key = this._runtimeKey(chat.id, member.id);
    const rt = this._getRuntime(chat.id, member.id);
    const pendingQueue = this._queues.get(key) || [];
    this._emit("member_progress", {
      chatId: chat.id,
      memberId: member.id,
      busy: Boolean(rt.busy),
      inTurn: Boolean(rt.inTurn),
      startedAt: Number(rt.startedAt || 0),
      status: member.status || "idle",
      currentTask: member.currentTask || "",
      lastActivity: String(rt.lastActivity || ""),
      depsWarming: Boolean(rt.depsWarming),
      verification: rt.verification || null,
      activeBatchId: rt.activeBatchId || null,
      pendingCount: pendingQueue.length,
      pendingJobs: pendingQueue.slice(0, 12).map((j, index) => this._formatQueuedJobForApi(j, index)),
      progress: sanitizeMemberProgress(rt.progress, { role: member.role, engine: member.engine }),
      workLog: Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [],
      planSteps: Array.isArray(rt.planSteps) ? rt.planSteps : [],
      usage: rt.liveUsage || member.lastUsage || null,
      updatedAt: Date.now(),
      ...overrides,
    });
  }

  _createPooledSessionForProfile(profile = {}) {
    return createPooledAgySessionFromProfile(this, profile, {
      defaultProviderId: DEFAULT_PROVIDER_ID,
      resolveCanonicalProviderBin,
      buildAgyArgs,
    });
  }

  _buildPoolProfileForMember(chat, member, { model = "", effort = "", mode = "", permissionMode = "" } = {}) {
    const provider = normalizeProviderId(member?.provider || chat?.provider);
    const effectiveCwd = this.getEffectiveCwd(chat, member);
    const addDirs = this.getEffectiveAddDirs(chat, member, effectiveCwd);
    const effectivePerm = permissionMode
      ? normalizePermissionMode(permissionMode, "full_auto")
      : this._getEffectivePermissionMode(chat, member);
    const effectiveModel = String(model || this.getEffectiveModel(member, chat) || "").trim();
    const effectiveEffort = String(effort || member?.effort || "").trim();
    const overrides = this._resolveProviderRuntimeOverrides(provider);
    const env = this._buildMemberEnv(chat, member);
    const rawBin = overrides.bin || (provider === DEFAULT_PROVIDER_ID ? this._config.agyBin : "");
    const bin = resolveCanonicalProviderBin(provider, { bin: rawBin, env });
    const extraArgs = provider === DEFAULT_PROVIDER_ID ? this.getEffectiveExtraArgs() : [];
    const profile = {
      provider, cwd: effectiveCwd, model: effectiveModel, effort: effectiveEffort,
      mode: String(mode || member?.mode || "auto").trim() || "auto",
      permissionMode: effectivePerm, permissionProfile: resolveMemberPermissionProfile(member), addDirs, bin, extraArgs, env,
      ...(shouldEnableInteractivePermission(this.permissionGuard, effectivePerm) ? { interactivePermission: true } : {}),
    };
    profile.profileKey = buildProfileKey(profile);
    return profile;
  }

  hintWarmWorkspace({
    chatId = "",
    workspaceId = "",
    cwd = "",
    provider = "",
    model = "",
    effort = "",
    permissionMode = "",
    count = 1,
  } = {}) {
    if (this._stopping || this._stopped) {
      return Promise.resolve({ ok: true, skipped: true, reason: "stopping" });
    }
    if (!this.sessionPoolManager || (this._usesCustomSessionFactory && !this._hasExplicitSessionPool)) {
      return Promise.resolve({ ok: true, skipped: true, reason: "no_pool" });
    }
    const chat = chatId ? this._getRawChat(chatId) : null;
    const ws =
      !chat && workspaceId && typeof this.workspaceStore?.get === "function"
        ? this.workspaceStore.get(workspaceId)
        : chat
          ? this._resolveChatWorkspace(chat)
          : null;
    const resolvedProvider = normalizeProviderId(
      provider || chat?.provider || this._resolveDefaultChatProvider(),
    );
    const resolvedCwd = String(
      cwd || chat?.defaultCwd || ws?.folders?.[0] || this._config.defaultCwd || this.rootDir,
    ).trim();
    const resolvedModel = String(
      model ||
        (resolvedProvider === DEFAULT_PROVIDER_ID ? ws?.defaultModel : "") ||
        this._resolveProviderDefaultModel(resolvedProvider) ||
        this._config.moderatorModel ||
        this._config.fallbackModel ||
        "",
    ).trim();
    const resolvedEffort = String(
      effort ||
        (resolvedProvider === DEFAULT_PROVIDER_ID ? ws?.defaultEffort : "") ||
        this._resolveProviderDefaultEffort(resolvedProvider) ||
        "",
    ).trim();
    const resolvedPerm = normalizePermissionMode(
      permissionMode || chat?.permissionMode || ws?.defaultPermissionMode || "full_auto",
      "full_auto",
    );
    const overrides = this._resolveProviderRuntimeOverrides(resolvedProvider);
    const rawBin = overrides.bin || (resolvedProvider === DEFAULT_PROVIDER_ID ? this._config.agyBin : "");
    const bin = resolveCanonicalProviderBin(resolvedProvider, { bin: rawBin });
    const addDirs = Array.isArray(ws?.folders) ? ws.folders.filter((f) => f && f !== resolvedCwd) : [];
    const profile = {
      provider: resolvedProvider, cwd: resolvedCwd, model: resolvedModel, effort: resolvedEffort,
      permissionMode: resolvedPerm, addDirs, bin,
      extraArgs: resolvedProvider === DEFAULT_PROVIDER_ID ? this.getEffectiveExtraArgs() : [],
      ...(shouldEnableInteractivePermission(this.permissionGuard, resolvedPerm) ? { interactivePermission: true } : {}),
    };
    profile.profileKey = buildProfileKey(profile);

    // If pool has no factory registered for this provider, skip safely without throwing
    const hasFactory =
      typeof this.sessionPoolManager._resolveFactory === "function"
        ? Boolean(this.sessionPoolManager._resolveFactory(resolvedProvider))
        : true;
    if (!hasFactory) {
      return Promise.resolve({ ok: true, skipped: true, reason: "no_provider_factory", profileKey: profile.profileKey });
    }

    const desiredCount = Math.max(1, Math.min(8, Math.floor(Number(count) || 1)));
    return Promise.resolve(this.sessionPoolManager.hintWarmProfile(profile, { count: desiredCount }))
      .then((res) => ({ ok: true, skipped: false, ...res }))
      .catch((err) => ({ ok: false, skipped: true, error: err?.message || String(err), profileKey: profile.profileKey }));
  }

  getPreviewConfig() {
    return {
      domainSuffix: this._config.previewDomainSuffix || DEFAULT_PREVIEW_DOMAIN_SUFFIX,
      usePortless: this._config.previewUsePortless ?? true,
      repoCommands: this._config.previewRepoCommands || {},
    };
  }

  getAutoCompactConfig() {
    return normalizeCollabAutoCompactConfig(this._config.autoCompact);
  }

  _getScalingDefaults() {
    return {
      dynamicScalingEnabled: this._config.dynamicScalingEnabled !== false,
      maxDevInstances: clampInt(this._config.maxDevInstances, 1, 8, DEFAULT_MAX_DEV_INSTANCES),
      maxQaInstances: clampInt(this._config.maxQaInstances, 1, 6, DEFAULT_MAX_QA_INSTANCES),
      maxTotalDynamicMembers: clampInt(this._config.maxTotalDynamicMembers, 1, 16, DEFAULT_MAX_TOTAL_DYNAMIC_MEMBERS),
    };
  }

  _getEffectiveScaling(chat) {
    const d = this._getScalingDefaults();
    const ov = chat?.scaling && typeof chat.scaling === "object" ? chat.scaling : null;
    return {
      enabled: ov && ov.enabled !== undefined ? Boolean(ov.enabled) : d.dynamicScalingEnabled,
      maxDev: ov && ov.maxDev !== undefined ? clampInt(ov.maxDev, 1, 8, d.maxDevInstances) : d.maxDevInstances,
      maxQa: ov && ov.maxQa !== undefined ? clampInt(ov.maxQa, 1, 6, d.maxQaInstances) : d.maxQaInstances,
      maxTotalDynamic:
        ov && ov.maxTotalDynamic !== undefined
          ? clampInt(ov.maxTotalDynamic, 1, 16, d.maxTotalDynamicMembers)
          : d.maxTotalDynamicMembers,
    };
  }

  _collectActivePreviewDomains(excludeChatId = "") {
    const used = new Set();
    for (const c of this.state.chats || []) {
      if (!c || c.status === "archived" || c.id === excludeChatId) continue;
      const d = String(c.previewDomain || "").trim().toLowerCase();
      if (d) used.add(d);
    }
    return used;
  }

  _resolveChatPreviewDomain(chat, { explicit = "", existingDomains = null } = {}) {
    const suffix = this._config.previewDomainSuffix || DEFAULT_PREVIEW_DOMAIN_SUFFIX;
    const used = existingDomains || this._collectActivePreviewDomains(chat?.id || "");
    const raw = String(explicit || chat?.previewDomain || "").trim();
    if (raw) {
      const normalized = normalizePreviewDomain(raw, suffix);
      return normalized;
    }
    return buildDefaultPreviewDomain(chat || {}, {
      domainSuffix: suffix,
      existingDomains: used,
    });
  }

  _getProvidersConfig() {
    const raw = this.deps?.getRawConfig?.()?.providers ?? this._providersConfig ?? null;
    return normalizeProvidersConfig(raw);
  }

  _resolveProviderRuntimeOverrides(providerId) {
    const pid = normalizeProviderId(providerId);
    const pCfg = this._getProvidersConfig();
    const item = pCfg.items?.[pid] || {};
    const rawBin = String(item.binPath || "").trim();
    const rawCodexHome = pid === "codex" ? String(item.codexHome || "").trim() : "";
    return {
      enabled: pid === DEFAULT_PROVIDER_ID ? true : item.enabled === true,
      bin: rawBin ? expandHomePath(rawBin) : "",
      codexHome: rawCodexHome ? expandHomePath(rawCodexHome) : "",
      defaultModel: String(item.defaultModel || "").trim(),
      defaultEffort: normalizeEffort(item.defaultEffort || ""),
    };
  }

  _resolveDefaultChatProvider() {
    const pCfg = this._getProvidersConfig();
    const candidate = normalizeProviderId(pCfg.defaultProvider);
    if (candidate === DEFAULT_PROVIDER_ID) return DEFAULT_PROVIDER_ID;
    const item = pCfg.items?.[candidate];
    if (!item || item.enabled !== true) return DEFAULT_PROVIDER_ID;
    const adapter = this.providerRegistry?.get?.(candidate);
    if (!adapter) return DEFAULT_PROVIDER_ID;
    if (adapter._isBuiltIn) {
      const binTarget = String(item.binPath || adapter.binary || candidate).trim();
      if (!resolveBinaryPath(binTarget)) return DEFAULT_PROVIDER_ID;
    }
    return candidate;
  }

  _resolveProviderDefaultModel(providerId) {
    const pid = normalizeProviderId(providerId);
    const overrides = this._resolveProviderRuntimeOverrides(pid);
    if (overrides.defaultModel) return overrides.defaultModel;
    const discoverOpts = overrides.codexHome ? { codexHome: overrides.codexHome } : {};
    if (typeof this.providerRegistry?.resolveDefaultModel === "function") {
      const resolved = String(this.providerRegistry.resolveDefaultModel(pid, discoverOpts) || "").trim();
      if (resolved) return resolved;
    }
    const adapter = this.providerRegistry?.get?.(pid);
    return String(adapter?.defaultModel || "").trim();
  }

  _resolveProviderDefaultEffort(providerId) {
    const pid = normalizeProviderId(providerId);
    const overrides = this._resolveProviderRuntimeOverrides(pid);
    if (overrides.defaultEffort) return overrides.defaultEffort;
    const discoverOpts = overrides.codexHome ? { codexHome: overrides.codexHome } : {};
    if (typeof this.providerRegistry?.resolveDefaultEffort === "function") {
      return normalizeEffort(this.providerRegistry.resolveDefaultEffort(pid, discoverOpts));
    }
    const adapter = this.providerRegistry?.get?.(pid);
    return normalizeEffort(adapter?.defaultEffort || "");
  }

  _resolveMemberContextWindowMax(member, chat = null, modelName = "") {
    const provider = normalizeProviderId(member?.provider || chat?.provider);
    const model = String(modelName || this._resolveMemberModel(member, chat) || "").trim();
    const overrides = this._resolveProviderRuntimeOverrides(provider);
    const discoverOpts = overrides.codexHome ? { codexHome: overrides.codexHome } : {};
    if (typeof this.providerRegistry?.resolveModelContextWindow === "function") {
      const fromRegistry = Number(this.providerRegistry.resolveModelContextWindow(provider, model, discoverOpts) || 0);
      if (Number.isFinite(fromRegistry) && fromRegistry > 0) return Math.round(fromRegistry);
    } else {
      const adapter = this.providerRegistry?.get?.(provider);
      const matched = Array.isArray(adapter?.models)
        ? adapter.models.find((m) => m && (m.id === model || m.baseId === model))
        : null;
      if (matched?.contextWindowMax > 0) return Math.round(Number(matched.contextWindowMax));
      if (adapter?.configContextWindow > 0) return Math.round(Number(adapter.configContextWindow));
    }
    return resolveContextWindowMax(model);
  }

  _resolveMemberModel(member, chat = null) {
    if (member?.model) return String(member.model).trim();
    const provider = normalizeProviderId(member?.provider || chat?.provider);
    if (provider !== DEFAULT_PROVIDER_ID) {
      const resolved = this._resolveProviderDefaultModel(provider);
      if (resolved) return resolved;
    }
    const ws = chat ? this._resolveChatWorkspace(chat) : null;
    if (ws?.defaultModel) return String(ws.defaultModel).trim();
    const defaultProviderModel = this._resolveProviderDefaultModel(DEFAULT_PROVIDER_ID);
    if (member?.role === "moderator") {
      return this._config.moderatorModel || this._config.fallbackModel || defaultProviderModel;
    }
    return this._config.roleModel || this._config.mrDevModel || this._config.fallbackModel || defaultProviderModel;
  }

  getEffectiveModel(member, chat = null) {
    return this._resolveMemberModel(member, chat);
  }

  _getEffectivePermissionMode(chat, member = null) {
    const chatMode = normalizePermissionMode(chat?.permissionMode, "full_auto");
    if (chatMode === "readonly") return "readonly";
    if (member?.permissionMode) {
      return normalizePermissionMode(member.permissionMode, chatMode);
    }
    if (member?.role === "mr_review" && member?.engine === "agy") {
      return "readonly";
    }
    return chatMode;
  }

  _buildMemberEnv(chat, member) {
    const ws = this._resolveChatWorkspace(chat);
    const merged = {};
    if (ws?.envVars && typeof ws.envVars === "object") {
      for (const [k, v] of Object.entries(ws.envVars)) {
        const key = String(k || "").trim();
        if (!key || isProtectedEnvKey(key)) continue;
        if (v === undefined || v === null) continue;
        merged[key] = String(v);
      }
    }
    const adminBaseUrl = String(this.deps.getAdminBaseUrl?.() || "http://127.0.0.1:18765").replace(/\/+$/, "");
    const rootBrowserCtl = path.join(this.rootDir, "src", "browser-ctl.mjs");
    const browserCtlPath = fs.existsSync(rootBrowserCtl)
      ? rootBrowserCtl
      : path.join(this.codeDir, "src", "browser-ctl.mjs");
    const rootLockedUseCtl = path.join(this.rootDir, "src", "locked-use-ctl.mjs");
    const lockedUseCtlPath = fs.existsSync(rootLockedUseCtl)
      ? rootLockedUseCtl
      : path.join(this.codeDir, "src", "locked-use-ctl.mjs");
    merged.WORKBENCH_BRIDGE_URL = adminBaseUrl;
    merged.WORKBENCH_CHAT_ID = chat.id;
    merged.WORKBENCH_MEMBER_ID = member.id;
    merged.WORKBENCH_PREVIEW_DOMAIN = String(chat.previewDomain || "");
    merged.WORKBENCH_BROWSER_CTL = browserCtlPath;
    merged.WORKBENCH_LOCKED_USE_CTL = lockedUseCtlPath;
    return merged;
  }

  _resolveChatWorkspace(chat) {
    const wsId = String(chat?.workspaceId || "").trim();
    if (!wsId || wsId === WORKSPACE_NONE) return null;
    const store = this.workspaceStore;
    if (!store) return null;
    if (typeof store.getRaw === "function") {
      return store.getRaw(wsId) || null;
    }
    if (typeof store.get !== "function") return null;
    return store.get(wsId) || null;
  }

  getEffectiveCwd(chat, member = null) {
    const wsFirstFolder = this._resolveChatWorkspace(chat)?.folders?.[0] || "";
    const candidates = [
      member?.worktreePath,
      member?.cwd,
      chat?.worktree?.worktreePath,
      chat?.defaultCwd,
      wsFirstFolder,
      member?.repoPath,
      chat?.worktree?.repoPath,
      this._config.defaultCwd,
      this._config.fallbackCwd,
      this.rootDir,
    ];
    let firstNonEmpty = "";
    for (const raw of candidates) {
      let dir = String(raw || "").trim();
      if (!dir) continue;
      if (dir === "~" || dir.startsWith("~/") || dir.startsWith("~\\")) {
        dir = normalizeWorkspaceFolderPath(dir);
      }
      if (!firstNonEmpty) firstNonEmpty = dir;
      if (isExistingDir(dir)) return dir;
    }
    return isExistingDir(process.cwd()) ? process.cwd() : firstNonEmpty || this.rootDir;
  }

  _clearWorktreeReferences(chat, removedWorktreePath, { targetMembers = [], fallbackRepoPath = "" } = {}) {
    if (!chat || !removedWorktreePath) return false;
    invalidateDirCache(removedWorktreePath);
    let changed = false;

    if (chat.worktree?.worktreePath && isSameNormalizedPath(chat.worktree.worktreePath, removedWorktreePath)) {
      const wtRepo = String(chat.worktree.repoPath || fallbackRepoPath || "").trim();
      chat.worktree = null;
      changed = true;
      if (chat.defaultCwd && isSameNormalizedPath(chat.defaultCwd, removedWorktreePath)) {
        chat.defaultCwd = wtRepo && isExistingDir(wtRepo, { bypassCache: true }) ? wtRepo : "";
      }
    } else if (chat.defaultCwd && isSameNormalizedPath(chat.defaultCwd, removedWorktreePath)) {
      const fbRepo = String(fallbackRepoPath || "").trim();
      chat.defaultCwd = fbRepo && isExistingDir(fbRepo, { bypassCache: true }) ? fbRepo : "";
      changed = true;
    }

    const membersToCheck = new Set([...(chat.members || []), ...(Array.isArray(targetMembers) ? targetMembers : [])]);
    for (const m of membersToCheck) {
      if (!m) continue;
      if (m.worktreePath && isSameNormalizedPath(m.worktreePath, removedWorktreePath)) {
        m.worktreePath = "";
        m.ownedWorktree = false;
        changed = true;
      }
      if (m.cwd && isSameNormalizedPath(m.cwd, removedWorktreePath)) {
        m.cwd = "";
        changed = true;
      }
    }

    if (clearPeerWorktreeRef(chat, removedWorktreePath)) changed = true;
    if (changed) {
      this._recycleIdleChatSessions(chat);
    }
    return changed;
  }

  getEffectiveAddDirs(chat, member = null, resolvedCwd = "") {
    const ws = this._resolveChatWorkspace(chat);
    const effectiveCwd = resolvedCwd || this.getEffectiveCwd(chat, member);
    const extraReadDirs = collectMemberExtraReadDirs({ chat, member, workspace: ws, config: this.deps?.getRawConfig?.() || this._config, pluginHost: this.pluginHost, resolvedCwd: effectiveCwd });
    return mergeEffectiveAddDirs({ candidates: [...(Array.isArray(ws?.folders) ? ws.folders : []), ...extraReadDirs], excludeCwd: effectiveCwd });
  }

  getWritableAddDirs(chat, member = null, resolvedCwd = "") {
    const ws = this._resolveChatWorkspace(chat);
    const effectiveCwd = resolvedCwd || this.getEffectiveCwd(chat, member);
    const isPeer = isPeerReviewMember(member);
    const ownWt = !isPeer && member?.ownedWorktree && member?.worktreePath ? [member.worktreePath] : [];
    return mergeEffectiveAddDirs({ candidates: [...(Array.isArray(ws?.folders) ? ws.folders : []), ...ownWt], excludeCwd: effectiveCwd, excludePaths: isPeer ? resolveMemberProtectedPaths(chat, member, effectiveCwd) : [] });
  }

  _recycleIdleMemberSession(chat, m) {
    if (!chat || !m || m.engine !== "agy") return;
    const key = this._runtimeKey(chat.id, m.id);
    if (this._runtimes.get(key)?.inTurn) return;
    const s = this._sessions.get(key);
    if (s) { this._sessions.delete(key); this._closeOrReleaseSession(s, { conversationId: m.conversationId, reusable: false, immediate: true }); }
    this._dropWarmSessionForMember(m);
  }

  _recycleIdleChatSessions(chat) {
    for (const m of chat?.members || []) this._recycleIdleMemberSession(chat, m);
  }

  clearWorkspaceFromChats(workspaceId) {
    const targetId = String(workspaceId || "").trim();
    if (!targetId || targetId === WORKSPACE_NONE) return [];
    const wsStore = this.deps?.workspaceStore || null;
    const updatedChats = [];
    for (const chat of this.state.chats || []) {
      if (String(chat.workspaceId || "").trim() !== targetId) continue;
      const mod = (chat.members || []).find((m) => m.role === "moderator") || chat.members?.[0] || null;
      const candidateCwd = String(chat.defaultCwd || mod?.cwd || "").trim();
      const wouldMatchRemainingWs = Boolean(
        candidateCwd &&
          typeof wsStore?.findMatchingWorkspace === "function" &&
          wsStore.findMatchingWorkspace(candidateCwd, { excludeWorkspaceId: targetId }),
      );
      chat.workspaceId = wouldMatchRemainingWs ? WORKSPACE_NONE : "";
      this._recycleIdleChatSessions(chat);
      this._emitChatUpdated(chat);
      updatedChats.push(this._formatChatForApi(chat));
    }
    return updatedChats;
  }

  onWorkspaceFoldersChanged(workspaceId) {
    const targetId = String(workspaceId || "").trim();
    if (!targetId) return [];
    const affected = [];
    for (const chat of this.state.chats || []) {
      if (String(chat.workspaceId || "").trim() !== targetId) continue;
      this._recycleIdleChatSessions(chat);
      this._emitChatUpdated(chat, { persist: false });
      affected.push(this._formatChatForApi(chat));
    }
    return affected;
  }

  getEffectiveExtraArgs() {
    return this._config.extraArgs.length ? this._config.extraArgs : this._config.fallbackExtraArgs;
  }

  onEvent(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit(type, payload) {
    for (const fn of this._listeners) {
      try {
        fn({ type, ...payload });
      } catch {
        // Ignore listener errors
      }
    }
  }

  _nextId(prefix) {
    return `${prefix}_${Date.now()}_${++this._seq}`;
  }

  _runtimeKey(chatId, memberId) {
    return `${chatId}:${memberId}`;
  }

  _getRuntime(chatId, memberId) {
    const key = this._runtimeKey(chatId, memberId);
    let rt = this._runtimes.get(key);
    if (!rt) {
      rt = {
        busy: false,
        inTurn: false,
        turnSeq: 0,
        startedAt: 0,
        lastActivity: "",
        liveWorkLog: [],
        depsWarming: false,
        activeBatchId: null,
        activeTaskId: "",
        lastProgressAt: 0,
        preparingTurn: false,
        finalizingTurn: false,
        zombieRecoveredTurnSeq: 0,
        zombieRecoveredAt: 0,
        planSteps: [],
        progress: null,
        verification: null,
        compacting: false,
        compactingMode: "",
        compactingStartedAt: 0,
        lastAutoCompactAttemptAt: 0,
        lastAutoCompactCompletedAt: 0,
        lastAutoCompactTurnSeq: 0,
        resetEpoch: 0,
      };
      this._runtimes.set(key, rt);
    }
    return rt;
  }

  _getVerifyMaxAttempts() {
    const raw = this._config?.verifyMaxAttempts;
    return Number.isFinite(Number(raw)) ? Math.max(0, Math.round(Number(raw))) : DEFAULT_VERIFY_MAX_ATTEMPTS;
  }

  _collectBusyOrQueuedMemberIds(chat) {
    const set = new Set();
    for (const m of chat?.members || []) {
      const k = this._runtimeKey(chat.id, m.id);
      if (this._runtimes.get(k)?.busy || (this._queues.get(k) || []).length > 0) {
        set.add(m.id);
      }
    }
    return set;
  }

  _escalateVerificationFailureToModerator(chat, member, { verification = null, issues = [], errorMessage = "", job = null } = {}) {
    if (this._stopped || !chat || !member) return false;
    if (member.role === "moderator") return false;
    if (job?.isVerificationEscalation) return false;
    if (!this._isChatLive(chat) || chat.status === "archived") return false;

    const mod = (chat.members || []).find((m) => m.role === "moderator" && m.engine === "agy");
    if (!mod) return false;
    this._autoReflowState.clearChat(chat.id);

    const safeIssues = Array.isArray(issues) && issues.length > 0 ? issues : errorMessage ? [errorMessage] : ["任务未正常闭环"];
    const attempts = Number(verification?.attempts || 0);
    const maxAttempts = Number(verification?.maxAttempts ?? this._getVerifyMaxAttempts());
    const triggerPrompt = [
      `【系统完工自检升级 · 角色「@${member.label}」未闭环，请介入处理】`,
      `成员：@${member.label} (${member.roleTag || member.role}, id=${member.id})`,
      attempts > 0 ? `自检续跑：已尝试 ${attempts}/${maxAttempts} 次仍未通过` : "状态：执行中断/未通过完工自检",
      `检出问题：`,
      ...safeIssues.map((it, idx) => `${idx + 1}. ${it}`),
      "",
      "请主管理自主核查当前进展并优先直接重排/续推（重新指派、补充明确指令或改派其他角色继续闭环，不要轻易停下来反问主人）；仅当真实阻塞于不可逆高危外部操作、显式硬门禁或缺失外部凭据/人工交互时，才清晰向主人汇报请求裁决，避免整条协作链路卡死。",
    ].join("\n");

    void this._enqueueMemberTurn(chat.id, mod.id, {
      triggerPrompt,
      fromLabel: "系统自检守卫",
      isAutoHandoff: false,
      isVerificationEscalation: true,
    }).catch((err) => {
      this.logger?.warn?.(`[collab] moderator escalation failed for ${chat.id}/${member.id}: ${err.message}`);
    });
    return true;
  }

  /**
   * Zombie Busy Watchdog: detects members stuck in `busy` / `running` with no active drain loop
   * or dead/detached underlying session, resets them safely, drains pending queues, and notifies moderator.
   */
  sweepZombieBusyMembers({ now = Date.now(), zombieGraceMs = null, skipDrainKeys = null } = {}) {
    const graceMs = Math.max(0, Number(zombieGraceMs ?? this._config?.zombieGraceMs ?? 5_000));
    const recovered = [];
    for (const chat of this.state.chats || []) {
      if (!chat || chat.status === "archived") continue;
      for (const member of chat.members || []) {
        if (!member || member.engine !== "agy") continue;
        const key = this._runtimeKey(chat.id, member.id);
        const rt = this._runtimes.get(key) || null;
        if (rt?.compacting || this._activeCompacts.has(key)) continue;
        const isDraining = this._draining.has(key);
        const session = this._sessions.get(key) || null;
        const lastTouch = Number(rt?.lastProgressAt || rt?.startedAt || 0);
        const silentMs = lastTouch > 0 ? Math.max(0, now - lastTouch) : Infinity;
        const { reason: zombieReason, isOrphanedLock } = detectZombieBusyReason({ rt, member, isDraining, session, silentMs, graceMs, now });
        if (!zombieReason) continue;
        const targetRt = this._getRuntime(chat.id, member.id);
        const prevBatchId = targetRt.activeBatchId || null;
        const prevTaskId = targetRt.activeTaskId || "";
        const prevTurnSeq = Number(targetRt.turnSeq || 0);
        const isMod = member.role === "moderator";
        const canRestoreBarrier = !this._stopping && !this._stopped && this._isChatLive(chat) && chat.status !== "archived";
        const abortedProgress = this._computeMemberProgress(chat, member, {
          busy: false, inTurn: false, lastActivity: String(targetRt.lastActivity || ""), detail: zombieReason,
          workLog: Array.isArray(targetRt.liveWorkLog) ? targetRt.liveWorkLog : [], planSteps: Array.isArray(targetRt.planSteps) ? targetRt.planSteps : [],
          prevProgress: targetRt.progress || null, terminalState: "aborted", now,
        });
        const verification = createVerificationState({
          status: "failed", attempts: Number(targetRt.verification?.attempts || 0), maxAttempts: this._getVerifyMaxAttempts(),
          summary: isMod ? "检测到僵尸运行态，已自动复位" : "检测到僵尸运行态，已自动复位并通知主管理", issues: [zombieReason], checkedAt: now,
        });
        resetRuntimeForZombieRecovery(targetRt, { isOrphanedLock, abortedProgress, verification, now });
        targetRt.waitingForApproval = false;
        cancelMemberPendingApprovals(this.permissionGuard, chat.id, member.id, zombieReason);
        terminateZombieResources({ key, sessions: this._sessions, providerAborts: this._providerAborts, reason: zombieReason });
        if (isOrphanedLock) { this._draining.delete(key); this._drainTokens.delete(key); }
        const queuedLen = (this._queues.get(key) || []).length;
        const skipDrain = Boolean(skipDrainKeys?.has?.(key));
        member.status = queuedLen > 0 ? "idle" : "error";
        let batchStillActive = false;
        if (prevBatchId && prevTaskId) { this._settleBatchTask(chat, prevBatchId, prevTaskId, "error", zombieReason); batchStillActive = this._activeBatches.has(prevBatchId); }
        const modTurnSnap = isMod ? this._autoReflowState.finishModeratorTurn(chat.id, prevTurnSeq > 0 ? prevTurnSeq : undefined, { restoreBarrier: canRestoreBarrier }) : null;
        this._clearCheckpointInFlight(chat, member.id);
        this._appendTimeline(chat, {
          kind: "system", sender: { memberId: "system", role: "system", label: "防卡死看门狗", roleTag: "" },
          text: `检测到「@${member.label}」${zombieReason}，已自动复位运行状态${queuedLen > 0 ? `并恢复后续 ${queuedLen} 条排队任务` : !isMod ? "并通知主管理介入" : ""}。`,
          level: "warn", meta: { eventType: "zombie_busy_recovered", memberId: member.id, memberLabel: member.label, reason: zombieReason },
        });
        this._emitChatBusyMetaDelta(chat);
        if (queuedLen > 0) { if (!skipDrain) void this._drainMemberQueue(chat.id, member.id); }
        else if (isMod) {
          if (canRestoreBarrier && !skipDrain && !this._autoReflowState.hasActiveModeratorTurn(chat.id) && !this._flushPendingAutoReflow(chat)) {
            const pending = this._pendingAutoReflows.get(chat.id);
            const d = this._autoReflowState.evaluateModeratorZombieRecovery({
              chatId: chat.id, snapshot: modTurnSnap, canRestoreBarrier, skipDrain, queuedLen,
              hasActiveWorkers: this._hasOtherActiveNonModeratorAgyWork(chat, ""), hasRunningBatches: this._getRunningBatchesForChat(chat).length > 0,
              hasPendingReflow: Boolean(pending), hasDeferredBatchFallback: pending?.deferredBatchFallback === true,
            });
            if (d.clearStaleDeferredFallback) this._pendingAutoReflows.delete(chat.id);
            if (d.clearBarrier) this._autoReflowState.clearWaitBarrier(chat.id);
            if (d.action === "reflow_unobserved") {
              const lastM = (chat.members || []).find((m) => m.id === d.lastCompletion.memberId) || { id: d.lastCompletion.memberId, label: d.lastCompletion.memberLabel };
              const { lastModIdx, lastModTs, reflowPrompt } = this._buildAutoReflowContext(chat, lastM, member);
              if (!this._hasPendingWorkerQuestionSince(chat, member.id, lastModIdx, lastModTs)) this._dispatchOrQueueAutoReflow(chat, member, lastM, reflowPrompt, lastModIdx, lastModTs);
            }
          }
        } else if (canRestoreBarrier && (!prevBatchId || batchStillActive)) {
          this._pendingAutoReflows.delete(chat.id);
          this._escalateVerificationFailureToModerator(chat, member, { verification, issues: [zombieReason], errorMessage: zombieReason });
        }
        recovered.push({ chatId: chat.id, memberId: member.id, memberLabel: member.label, reason: zombieReason });
      }
    }
    return recovered;
  }

  _computeMemberProgress(chat, member, overrides = {}) {
    const key = this._runtimeKey(chat.id, member.id);
    const rt = this._runtimes.get(key) || null;
    const pendingCount = (this._queues.get(key) || []).length;
    if (member.role === "mr_review" && member.engine === "mr_gateway") {
      const dev = this._findPairedDev(chat, member);
      const pairedDevBusy = dev ? Boolean(this._runtimes.get(this._runtimeKey(chat.id, dev.id))?.busy) : false;
      return computeMemberProgress({
        role: member.role,
        engine: member.engine,
        memberStatus: member.status,
        mr: member.mr || null,
        pairedDevBusy,
        ...overrides,
      });
    }
    return computeMemberProgress({
      role: member.role,
      engine: member.engine,
      memberStatus: member.status,
      busy: Boolean(rt?.busy),
      inTurn: Boolean(rt?.inTurn),
      depsWarming: Boolean(rt?.depsWarming),
      lastActivity: String(rt?.lastActivity || ""),
      workLog: Array.isArray(rt?.liveWorkLog) ? rt.liveWorkLog : [],
      planSteps: Array.isArray(rt?.planSteps) ? rt.planSteps : [],
      prevProgress: rt?.progress || null,
      pendingCount,
      ...overrides,
    });
  }

  _refreshMemberProgress(chat, member, overrides = {}) {
    if (!chat || !member) return null;
    const rt = this._getRuntime(chat.id, member.id);
    const next = this._computeMemberProgress(chat, member, overrides);
    rt.progress = next;
    return next;
  }

  // MARK: - Persistence & Smooth Legacy Migration

  _loadOrMigrateState() {
    if (this.chatStore.hasPersistedData()) {
      try {
        this._perfBridge.loadPersistedChats();
      } catch (err) {
        this.logger.warn?.(`[collab] failed to load state: ${err.message}`);
      }
      return;
    }

    // First-run smooth migration from legacy orchestrator.json & mr-reviews.json
    const migrated = [];

    if (fs.existsSync(this.legacyMrReviewsPath)) {
      try {
        const rawMr = JSON.parse(fs.readFileSync(this.legacyMrReviewsPath, "utf8"));
        const tasks = Array.isArray(rawMr?.tasks) ? rawMr.tasks : [];
        for (const t of tasks) {
          if (!t || ["merged", "closed"].includes(t.status)) continue;
          const chat = this._migrateLegacyMrTask(t);
          if (chat) migrated.push(chat);
        }
        const bak = `${this.legacyMrReviewsPath}.bak`;
        if (!fs.existsSync(bak)) {
          fs.copyFileSync(this.legacyMrReviewsPath, bak);
        }
      } catch (err) {
        this.logger.warn?.(`[collab] legacy mr-reviews migration failed: ${err.message}`);
      }
    }

    if (fs.existsSync(this.legacyOrchestratorPath)) {
      try {
        const rawOrch = JSON.parse(fs.readFileSync(this.legacyOrchestratorPath, "utf8"));
        const subtasks = Array.isArray(rawOrch?.subtasks) ? rawOrch.subtasks : [];
        for (const s of subtasks) {
          if (!s || s.status === "done") continue;
          const chat = this._migrateLegacySubtask(s);
          if (chat) migrated.push(chat);
        }
        const bak = `${this.legacyOrchestratorPath}.bak`;
        if (!fs.existsSync(bak)) {
          fs.copyFileSync(this.legacyOrchestratorPath, bak);
        }
      } catch (err) {
        this.logger.warn?.(`[collab] legacy orchestrator migration failed: ${err.message}`);
      }
    }

    if (migrated.length > 0) {
      migrated.sort(compareChatsDesc);
      const seenDomains = new Set();
      for (const c of migrated) {
        c.previewDomain = buildDefaultPreviewDomain(c, {
          domainSuffix: this._config.previewDomainSuffix,
          existingDomains: seenDomains,
        });
        seenDomains.add(c.previewDomain.toLowerCase());
      }
      this.state.chats = migrated;
      this._rebuildChatIndex();
      this._persistState({ forceAll: true });
      this.logger.log?.(`[collab] migrated ${migrated.length} active legacy conversation(s) into state/chats/`);
    }
  }

  _rebuildChatIndex() {
    this._chatById.clear();
    for (const c of this.state.chats || []) {
      if (c?.id) this._chatById.set(c.id, c);
    }
  }

  _rehydrateActiveBatchesFromLoadedChats() {
    for (const chat of this.state.chats || []) {
      if (!chat || chat.status === "archived") continue;
      if (chat.activeDispatch && chat.activeDispatch.status === "running" && chat.activeDispatch.id) {
        this._activeBatches.set(chat.activeDispatch.id, { chatId: chat.id, batch: chat.activeDispatch });
      }
      if (Array.isArray(chat.checkpoint?.activeBatches)) {
        for (const b of chat.checkpoint.activeBatches) {
          if (!b || b.status !== "running" || !b.id) continue;
          if (this._activeBatches.has(b.id)) continue;
          const cloned = cloneActiveBatchForCheckpoint(b);
          if (cloned) {
            this._activeBatches.set(cloned.id, { chatId: chat.id, batch: cloned });
          }
        }
      }
    }
  }

  _normalizeLoadedChat(c, existingDomains = null) {
    const now = Date.now();
    const isArchived = c.status === "archived";
    let checkpoint = isArchived ? null : normalizeCheckpoint(c.checkpoint);
    const hasRecoverable = Boolean(checkpoint && hasCheckpointWork(checkpoint));

    if (!hasRecoverable) {
      checkpoint = null;
    } else {
      const fallbackInterruptedAt = Number(checkpoint.interruptedAt || checkpoint.updatedAt || c.updatedAt || now);
      if (checkpoint.status === "live" || checkpoint.status === "resuming") {
        checkpoint.status = "pending";
        if (!checkpoint.interruptedAt) checkpoint.interruptedAt = fallbackInterruptedAt;
        if (!checkpoint.reason) checkpoint.reason = "检测到进程异常退出，任务尚未完成";
      } else if (!checkpoint.interruptedAt) {
        checkpoint.interruptedAt = fallbackInterruptedAt;
      }
      for (const item of Object.values(checkpoint.inFlight || {})) {
        if (!item.interruptedAt) item.interruptedAt = checkpoint.interruptedAt || fallbackInterruptedAt;
        if (!item.interruptedReason) {
          item.interruptedReason = checkpoint.reason || "检测到进程异常退出，任务尚未完成";
        }
      }
      checkpoint.resumingMemberIds = [];
    }

    const recoverableMemberIds = new Set();
    if (checkpoint) {
      for (const mid of Object.keys(checkpoint.inFlight || {})) recoverableMemberIds.add(mid);
      for (const [mid, q] of Object.entries(checkpoint.queues || {})) {
        if (Array.isArray(q) && q.length > 0) recoverableMemberIds.add(mid);
      }
    }

    const members = Array.isArray(c.members)
      ? c.members.map((m) => {
          const isRecoverableMember = Boolean(checkpoint && m.engine === "agy" && recoverableMemberIds.has(m.id));
          const inFlightConvId = checkpoint?.inFlight?.[m.id]?.conversationId || "";
          const nextConvId = String(m.conversationId || inFlightConvId || "").trim();
          let nextStatus = m.status || "idle";
          if (m.engine === "agy") {
            if (isRecoverableMember) {
              nextStatus = "interrupted";
            } else if (nextStatus === "running" || nextStatus === "interrupted") {
              nextStatus = "idle";
            }
          }
          return {
            ...m,
            ...(m.mr && typeof m.mr === "object"
              ? {
                  mr: {
                    ...m.mr,
                    lastInboundSender: normalizeInboundSender(m.mr.lastInboundSender),
                  },
                }
              : {}),
            provider: m.engine === "agy" ? normalizeProviderId(m.provider) : String(m.provider || ""),
            ...(m.permissionMode ? { permissionMode: normalizePermissionMode(m.permissionMode, "full_auto") } : {}),
            ...(m.lastUsage && typeof m.lastUsage === "object" ? { lastUsage: m.lastUsage } : {}),
            ...(m.cumulativeUsage && typeof m.cumulativeUsage === "object" ? { cumulativeUsage: m.cumulativeUsage } : {}),
            ...(m.compactedSummary ? { compactedSummary: String(m.compactedSummary) } : {}),
            ...(Array.isArray(m.injectedCapabilityPacks)
              ? { injectedCapabilityPacks: normalizeInjectedCapabilityPacks(m.injectedCapabilityPacks) }
              : {}),
            ...(Array.isArray(m.injectedMemoryIds)
              ? { injectedMemoryIds: normalizeInjectedMemoryIds(m.injectedMemoryIds) }
              : {}),
            conversationId: nextConvId,
            specialty: normalizeSpecialty(m.specialty),
            ownedPaths: normalizeOwnedPaths(m.ownedPaths),
            currentTask: normalizeCurrentTask(m.currentTask || m.taskSummary),
            dynamic: Boolean(m.dynamic),
            allocatedBy: String(m.allocatedBy || "").trim(),
            allocationReason: String(m.allocationReason || "").trim().slice(0, 240),
            isolateWorktree: Boolean(m.isolateWorktree),
            status: nextStatus,
          };
        })
      : [];
    if (!members.some((m) => m.role === "moderator")) {
      members.unshift(this._createModeratorMember());
    }
    const id = String(c.id || this._nextId("chat"));
    const title = String(c.title || "协作对话");
    const suffix = this._config.previewDomainSuffix || DEFAULT_PREVIEW_DOMAIN_SUFFIX;
    let previewDomain = "";
    if (c.previewDomain) {
      try {
        previewDomain = normalizePreviewDomain(c.previewDomain, suffix);
      } catch {
        previewDomain = "";
      }
    }
    if (!previewDomain) {
      previewDomain = buildDefaultPreviewDomain(
        { id, title },
        {
          domainSuffix: suffix,
          existingDomains: existingDomains || this._collectActivePreviewDomains(id),
        },
      );
    }

    const checkpointReferencesBatch = (batchId) => {
      if (!checkpoint || !batchId) return false;
      if (checkpoint.activeBatch?.id === batchId) return true;
      for (const item of Object.values(checkpoint.inFlight || {})) {
        if (item?.batchId === batchId) return true;
      }
      for (const q of Object.values(checkpoint.queues || {})) {
        if (Array.isArray(q) && q.some((j) => j?.batchId === batchId)) return true;
      }
      return false;
    };

    let activeDispatch = null;
    const rawDispatch =
      c.activeDispatch && typeof c.activeDispatch === "object" && Array.isArray(c.activeDispatch.tasks)
        ? c.activeDispatch
        : !isArchived && checkpoint?.activeBatch && Array.isArray(checkpoint.activeBatch.tasks)
          ? checkpoint.activeBatch
          : null;

    if (rawDispatch) {
      const dispatchId = String(rawDispatch.id || this._nextId("batch"));
      const wasRunning = rawDispatch.status === "running";
      const preserveRunning = Boolean(!isArchived && wasRunning && checkpoint && checkpointReferencesBatch(dispatchId));
      const preservedNotify =
        rawDispatch.notifyOnAllDone !== undefined
          ? Boolean(rawDispatch.notifyOnAllDone)
          : Boolean(checkpoint?.activeBatch?.notifyOnAllDone);
      const preservedNotifyExplicit = Boolean(
        rawDispatch.notifyOnAllDoneExplicit || checkpoint?.activeBatch?.notifyOnAllDoneExplicit,
      );
      const preservedAutoDispatch = Boolean(
        rawDispatch.autoDispatchBatch || checkpoint?.activeBatch?.autoDispatchBatch,
      );
      activeDispatch = {
        id: dispatchId,
        title: String(rawDispatch.title || "并行协作分工"),
        reason: String(rawDispatch.reason || ""),
        status: preserveRunning ? "running" : wasRunning ? "partial_failed" : String(rawDispatch.status || "completed"),
        createdBy: String(rawDispatch.createdBy || ""),
        createdAt: Number(rawDispatch.createdAt || now),
        completedAt: preserveRunning ? 0 : wasRunning ? now : Number(rawDispatch.completedAt || 0),
        notifyOnAllDone: preserveRunning ? preservedNotify : false,
        ...(preserveRunning && preservedNotifyExplicit ? { notifyOnAllDoneExplicit: true } : {}),
        ...(preserveRunning && preservedAutoDispatch ? { autoDispatchBatch: true } : {}),
        ...(rawDispatch.autoReflowDeferred ? { autoReflowDeferred: true } : {}),
        tasks: rawDispatch.tasks.map((t) => ({
          taskId: String(t.taskId || this._nextId("task")),
          memberId: String(t.memberId || ""),
          memberLabel: String(t.memberLabel || ""),
          role: String(t.role || "dev"),
          specialty: normalizeSpecialty(t.specialty),
          ownedPaths: normalizeOwnedPaths(t.ownedPaths),
          taskSummary: normalizeCurrentTask(t.taskSummary),
          mode: String(t.mode || "reused"),
          status: preserveRunning ? String(t.status || "running") : t.status === "running" ? "aborted" : String(t.status || "done"),
          startedAt: Number(t.startedAt || 0),
          finishedAt: preserveRunning ? Number(t.finishedAt || 0) : t.status === "running" ? now : Number(t.finishedAt || 0),
          resultSnippet: String(t.resultSnippet || ""),
          ...(t.tier ? { tier: String(t.tier) } : {}),
          ...(t.deferredReflow ? { deferredReflow: true } : {}),
          ...(t.handedOffToWorker ? { handedOffToWorker: true } : {}),
        })),
      };
      if (preserveRunning && checkpoint) {
        const cpBatchId = String(checkpoint.activeBatch?.id || "");
        const keepExistingCpPrimary =
          Boolean(cpBatchId) &&
          cpBatchId !== activeDispatch.id &&
          checkpoint.activeBatch?.status === "running" &&
          checkpointReferencesBatch(cpBatchId);
        if (!keepExistingCpPrimary) {
          checkpoint.activeBatch = cloneActiveBatchForCheckpoint(activeDispatch);
        }
      }
    }
    if (!isArchived && checkpoint) {
      const checkpointHasWorkForBatch = (batchId) => {
        if (!batchId) return false;
        for (const item of Object.values(checkpoint.inFlight || {})) {
          if (item?.batchId === batchId) return true;
        }
        for (const q of Object.values(checkpoint.queues || {})) {
          if (Array.isArray(q) && q.some((j) => j?.batchId === batchId)) return true;
        }
        return false;
      };
      const keptBatches = [];
      const seenBatchIds = new Set();
      if (activeDispatch?.status === "running" && activeDispatch.id) {
        const clonedPrimary = cloneActiveBatchForCheckpoint(activeDispatch);
        if (clonedPrimary) {
          keptBatches.push(clonedPrimary);
          seenBatchIds.add(clonedPrimary.id);
        }
      }
      for (const rawB of checkpoint.activeBatches || []) {
        if (!rawB?.id || seenBatchIds.has(rawB.id)) continue;
        if (rawB.status !== "running" || !checkpointHasWorkForBatch(rawB.id)) continue;
        const cloned = cloneActiveBatchForCheckpoint(rawB);
        if (cloned) {
          keptBatches.push(cloned);
          seenBatchIds.add(cloned.id);
        }
      }
      checkpoint.activeBatches = keptBatches;
    }
    const pinned = !isArchived && Boolean(c.pinned);
    const rawPinnedAt = Number(c.pinnedAt || 0);
    const pinnedAt = pinned && Number.isFinite(rawPinnedAt) && rawPinnedAt > 0 ? rawPinnedAt : 0;
    return {
      id,
      title,
      status: isArchived ? "archived" : "active",
      pinned,
      pinnedAt,
      workspaceId: String(c.workspaceId || "").trim(),
      defaultCwd: String(c.defaultCwd || ""),
      ...(() => {
        const storedId = String(c.projectId || "").trim();
        const storedLabel = String(c.projectLabel || "").trim();
        if (storedId) return { projectId: storedId, projectLabel: storedLabel };
        return this._resolveChatProject(c.defaultCwd);
      })(),
      permissionMode: normalizePermissionMode(c.permissionMode, "full_auto"),
      previewDomain,
      worktree: c.worktree && typeof c.worktree === "object" ? c.worktree : null,
      ...(() => { const p = pruneMissingPeerWorktrees({ peerMrWorktrees: c.peerMrWorktrees }); return p.length > 0 ? { peerMrWorktrees: p } : {}; })(),
      linkedSession: extractPersistedLinkedSession(c),
      ...(c.forkedFrom && typeof c.forkedFrom === "object" ? { forkedFrom: c.forkedFrom } : {}),
      ...(c.automationMeta && typeof c.automationMeta === "object" ? { automationMeta: c.automationMeta } : {}),
      scaling: normalizeScalingOverride(c.scaling),
      activeDispatch,
      checkpoint,
      checkpoints: Array.isArray(c.checkpoints) ? c.checkpoints.slice(-50) : [],
      unreadCount: Number(c.unreadCount || 0),
      createdAt: Number(c.createdAt || now),
      updatedAt: Number(c.updatedAt || now),
      members,
      timeline: Array.isArray(c.timeline) ? c.timeline.slice(-MAX_CHAT_TIMELINE) : [],
      resources: Array.isArray(c.resources) ? c.resources : [],
      pendingQuestions: isArchived ? [] : this._normalizePendingQuestionsList(id, c.pendingQuestions),
      questionHistory: Array.isArray(c.questionHistory) ? c.questionHistory.slice(-MAX_QUESTION_HISTORY) : [],
      injectedMemories: Array.isArray(c.injectedMemories) ? c.injectedMemories.slice(-MAX_INJECTED_MEMORIES_LOG) : [],
    };
  }

  _migrateLegacySubtask(s) {
    const now = Date.now();
    const mod = this._createModeratorMember();
    const devId = this._nextId("mem");
    const dev = {
      id: devId,
      role: "dev",
      label: "研发",
      roleTag: "研发",
      builtin: false,
      engine: "agy",
      model: String(s.model || ""),
      effort: String(s.effort || ""),
      mode: VALID_MODES.has(String(s.mode || "auto")) ? String(s.mode) : "auto",
      cwd: String(s.cwd || ""),
      worktreePath: "",
      repoPath: "",
      ownedWorktree: false,
      systemPrompt: "",
      conversationId: String(s.conversationId || ""),
      lastSeenMsgId: "",
      status: "idle",
      createdAt: Number(s.createdAt || now),
    };
    const timeline = (Array.isArray(s.timeline) ? s.timeline : []).slice(-100).map((ev) => ({
      id: ev.id || this._nextId("msg"),
      ts: Number(ev.ts || now),
      kind: ev.role === "owner" ? "owner" : ev.role === "system" ? "system" : "member",
      sender:
        ev.role === "owner"
          ? { memberId: "owner", role: "owner", label: "我", roleTag: "" }
          : ev.role === "system"
            ? { memberId: "system", role: "system", label: ev.author || "系统", roleTag: "" }
            : { memberId: devId, role: "dev", label: "研发", roleTag: "研发" },
      text: String(ev.text || ""),
      attachments: Array.isArray(ev.attachments) ? ev.attachments : [],
      workLog: Array.isArray(ev.workLog) ? ev.workLog : [],
      meta: ev.meta || {},
    }));
    if (timeline.length > 0) {
      dev.lastSeenMsgId = timeline[timeline.length - 1].id;
    }
    return {
      id: this._nextId("chat"),
      title: String(s.title || "迁移子任务"),
      status: "active",
      pinned: false,
      pinnedAt: 0,
      workspaceId: "",
      defaultCwd: String(s.cwd || ""),
      worktree: null,
      linkedSession: null,
      unreadCount: 0,
      createdAt: Number(s.createdAt || now),
      updatedAt: Number(s.updatedAt || now),
      members: [mod, dev],
      timeline,
      resources: [],
    };
  }

  _migrateLegacyMrTask(t) {
    const now = Date.now();
    const mod = this._createModeratorMember();
    const devId = this._nextId("mem");
    const mrMemberId = this._nextId("mem");
    const rawWorktreePath = String(t.worktreePath || "").trim();
    const validWorktreePath = rawWorktreePath && isExistingDir(rawWorktreePath) ? rawWorktreePath : "";
    const rawRepoPath = String(t.repoPath || "").trim();
    const dev = {
      id: devId,
      role: "dev",
      label: "研发",
      roleTag: "研发",
      builtin: false,
      engine: "agy",
      model: String(t.model || this._config.mrDevModel || ""),
      effort: String(t.effort || ""),
      mode: VALID_MODES.has(String(t.mode || "auto")) ? String(t.mode) : "auto",
      cwd: validWorktreePath || rawRepoPath,
      worktreePath: validWorktreePath,
      repoPath: rawRepoPath,
      ownedWorktree: Boolean(validWorktreePath && t.ownedWorktree),
      systemPrompt: "",
      conversationId: String(t.conversationId || ""),
      lastSeenMsgId: "",
      status: "idle",
      createdAt: Number(t.createdAt || now),
    };
    const mrMember = {
      id: mrMemberId,
      role: "mr_review",
      label: "MR评审",
      roleTag: "MR 评审",
      builtin: false,
      engine: "mr_gateway",
      pairedDevMemberId: devId,
      status: ACTIVE_MR_STATUSES.has(t.status) ? "reviewing" : t.status || "reviewing",
      createdAt: Number(t.createdAt || now),
      mr: {
        repoId: String(t.repoId || ""),
        mrId: String(t.mrId || ""),
        repoName: String(t.repoName || ""),
        title: String(t.title || `MR !${t.mrId}`),
        mrUrl: String(t.mrUrl || ""),
        sourceBranch: String(t.sourceBranch || ""),
        targetBranch: String(t.targetBranch || "master"),
        groupSessionId: String(t.groupSessionId || ""),
        autoMerge: t.autoMerge ?? true,
        requestInitialReview: Boolean(t.requestInitialReview),
        note: String(t.note || ""),
        reviewers: Array.isArray(t.reviewers) ? t.reviewers : [],
        reviewerIndex: Number(t.reviewerIndex || 0),
        currentReviewer: t.currentReviewer || null,
        lastInboundSender: normalizeInboundSender(t.lastInboundSender),
        triedReviewerIds: Array.isArray(t.triedReviewerIds) ? t.triedReviewerIds : [],
        round: Number(t.round || 0),
        sameRootCauseStreak: Number(t.sameRootCauseStreak || 0),
        lastRootCauseTag: String(t.lastRootCauseTag || ""),
        deepAuditMode: Boolean(t.deepAuditMode),
        sentGroupMsgIds: Array.isArray(t.sentGroupMsgIds) ? t.sentGroupMsgIds : [],
        checkpointsSummary: t.checkpointsSummary || null,
        lastError: String(t.lastError || ""),
        allPassNotifiedAt: 0,
        lastNotifiedPendingAiSig: "",
      },
    };
    const timeline = (Array.isArray(t.timeline) ? t.timeline : []).slice(-80).map((ev) => ({
      id: ev.id || this._nextId("msg"),
      ts: Number(ev.ts || now),
      kind: ev.side === "owner" ? "owner" : ev.side === "system" ? "system" : "member",
      sender:
        ev.side === "owner"
          ? { memberId: "owner", role: "owner", label: "我", roleTag: "" }
          : ev.side === "worker"
            ? { memberId: devId, role: "dev", label: "研发", roleTag: "研发" }
            : ev.side === "reviewer" || ev.side === "code_review"
              ? { memberId: mrMemberId, role: "mr_review", label: "MR评审", roleTag: "MR 评审" }
              : { memberId: "system", role: "system", label: ev.author || "系统", roleTag: "" },
      subtitle: ev.author || "",
      text: String(ev.text || ""),
      workLog: Array.isArray(ev.workLog) ? ev.workLog : [],
      meta: ev.meta || {},
    }));
    if (timeline.length > 0) {
      dev.lastSeenMsgId = timeline[timeline.length - 1].id;
    }
    return {
      id: this._nextId("chat"),
      title: `${t.repoName || "MR"} !${t.mrId}${t.title ? ` · ${t.title}` : ""}`,
      status: "active",
      pinned: false,
      pinnedAt: 0,
      workspaceId: "",
      defaultCwd: rawRepoPath || validWorktreePath,
      worktree: validWorktreePath
        ? {
            repoPath: rawRepoPath,
            worktreePath: validWorktreePath,
            branch: String(t.sourceBranch || ""),
            owned: Boolean(t.ownedWorktree),
          }
        : null,
      linkedSession: null,
      unreadCount: 0,
      createdAt: Number(t.createdAt || now),
      updatedAt: Number(t.updatedAt || now),
      members: [mod, mrMember, dev],
      timeline,
      resources: [],
    };
  }

  getChatFilePath(chatId) {
    try {
      return this.chatStore.getChatFilePath(chatId);
    } catch {
      return "";
    }
  }

  getChatReferenceContext(chatId, { query = "", maxMessages = 16, maxChars = 5500 } = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) return null;
    return buildChatReferenceContext(chat, {
      query,
      maxMessages,
      maxChars,
      filePath: this.getChatFilePath(chat.id),
    });
  }

  _mergeAndEnrichAttachments(attachments = [], chatRefs = []) {
    const combined = [];
    if (Array.isArray(attachments)) {
      for (const item of attachments) {
        if (item && typeof item === "object") combined.push(item);
      }
    }
    if (Array.isArray(chatRefs)) {
      for (const ref of chatRefs) {
        if (typeof ref === "string") {
          const id = ref.trim();
          if (id) combined.push({ kind: "chat_ref", chatId: id });
        } else if (ref && typeof ref === "object") {
          const id = String(ref.chatId || ref.id || "").trim();
          if (id) combined.push({ ...ref, kind: "chat_ref", chatId: id });
        }
      }
    }

    const normalized = normalizeAttachments(combined);
    const deduped = [];
    const seenChatRefs = new Map();
    for (const att of normalized) {
      if (att.kind !== "chat_ref") {
        deduped.push(att);
        continue;
      }
      const existing = seenChatRefs.get(att.chatId);
      if (existing) {
        if (!existing.note && att.note) existing.note = att.note;
        continue;
      }
      const target = this._getRawChat(att.chatId);
      const enriched = target
        ? {
            ...att,
            title: String(target.title || att.title || target.id).trim().slice(0, 200),
            name: String(target.title || att.name || target.id).trim().slice(0, 200),
            status: target.status === "archived" ? "archived" : "active",
            updatedAt: Number(target.updatedAt || att.updatedAt || 0),
            messageCount: Array.isArray(target.timeline) ? target.timeline.length : Number(att.messageCount || 0),
            defaultCwd: String(target.defaultCwd || att.defaultCwd || "").trim(),
            filePath: this.getChatFilePath(att.chatId) || att.filePath || "",
          }
        : att;
      seenChatRefs.set(enriched.chatId, enriched);
      deduped.push(enriched);
    }
    return deduped;
  }

  _isChatLive(chat) {
    return Boolean(chat?.id) && this._getRawChat(chat.id) === chat;
  }

  _persistChat(chat, { urgent = true, debounceMs = 150 } = {}) {
    if (!this._isChatLive(chat) || chat?._lazyStub) return;
    this._dirtyChatIds.add(chat.id);
    try {
      if (urgent) this.chatStore.saveChat(chat);
      else this.chatStore.scheduleSaveChat(chat, { debounceMs });
      this._dirtyChatIds.delete(chat.id);
    } catch (err) {
      this.logger.warn?.(`[collab] failed to persist chat ${chat.id}: ${err.message}`);
    }
  }
  persistChatById(chatId, { urgent = false, debounceMs = 150 } = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) return false;
    this._persistChat(chat, { urgent, debounceMs });
    return true;
  }
  _persistState({ forceAll = false } = {}) {
    this._perfBridge.persistState({ forceAll });
  }

  // MARK: - Formatting & Introspection

  _createModeratorMember(overrides = {}) {
    return {
      id: this._nextId("mem"),
      role: "moderator",
      label: "主管理",
      roleTag: "主管理",
      builtin: true,
      engine: "agy",
      provider: normalizeProviderId(overrides.provider),
      model: String(overrides.model || "").trim(),
      effort: normalizeEffort(overrides.effort),
      mode: normalizeMode(overrides.mode),
      ...(overrides.permissionMode ? { permissionMode: normalizePermissionMode(overrides.permissionMode, "full_auto") } : {}),
      cwd: String(overrides.cwd || "").trim(),
      specialty: "",
      ownedPaths: [],
      currentTask: "",
      dynamic: false,
      allocatedBy: "",
      allocationReason: "",
      isolateWorktree: Boolean(overrides.isolateWorktree),
      systemPrompt: "",
      conversationId: "",
      lastSeenMsgId: "",
      lastUsage: null,
      cumulativeUsage: null,
      compactedSummary: "",
      injectedCapabilityPacks: [],
      injectedMemoryIds: [],
      status: "idle",
      createdAt: Date.now(),
    };
  }

  _formatQueuedJobForApi(job, index = 0) {
    if (!job || typeof job !== "object") return null;
    if (!job.id) job.id = this._nextId("qjob");
    const rawSnippet = job.snippet || job.originalTriggerPrompt || job.triggerPrompt || "";
    return {
      id: String(job.id),
      index,
      fromLabel: String(job.fromLabel || "我"),
      snippet: String(rawSnippet).replace(/\s+/g, " ").trim().slice(0, 300),
      queuedAt: Number(job.queuedAt || 0),
      isAutoHandoff: Boolean(job.isAutoHandoff),
      delivery: normalizeQueueDeliveryMode(job.delivery),
      pendingOwnerMessage: Boolean(job.deferredOwnerState),
    };
  }

  _formatMemberForApi(chat, m, instanceIndex = 0) {
    const key = this._runtimeKey(chat.id, m.id);
    const rt = this._runtimes.get(key) || {
      busy: false,
      inTurn: false,
      startedAt: 0,
      lastActivity: "",
      liveWorkLog: [],
      depsWarming: false,
      activeBatchId: null,
      activeTaskId: "",
    };
    const pendingQueue = this._queues.get(key) || [];
    const pendingCount = pendingQueue.length;
    const pendingJobs = pendingQueue.slice(0, 12).map((j, index) => this._formatQueuedJobForApi(j, index));
    const effectiveModel = m.engine === "agy" ? this.getEffectiveModel(m, chat) : "";
    const effectiveCwd = m.engine === "agy" ? this.getEffectiveCwd(chat, m) : "";
    const effectiveProvider = m.engine === "agy" ? normalizeProviderId(m.provider) : String(m.provider || "");
    const effectivePermissionMode = m.engine === "agy" ? this._getEffectivePermissionMode(chat, m) : "";
    const progress =
      m.role === "mr_review" && m.engine === "mr_gateway"
        ? this._computeMemberProgress(chat, m)
        : rt.busy
          ? rt.progress && rt.progress.source !== "phase"
            ? rt.progress
            : this._computeMemberProgress(chat, m)
          : pendingCount > 0
            ? this._computeMemberProgress(chat, m, { busy: false, inTurn: false, pendingCount })
            : rt.progress && rt.progress.source !== "phase"
              ? {
                  ...rt.progress,
                  steps: Array.isArray(rt.progress.steps) ? rt.progress.steps.map((s) => ({ ...s })) : [],
                }
              : this._computeMemberProgress(chat, m, { busy: false, inTurn: false, pendingCount: 0 });
    const verification = rt.verification
      ? createVerificationState({
          ...rt.verification,
          maxAttempts: rt.verification.maxAttempts ?? this._getVerifyMaxAttempts(),
        })
      : createVerificationState({
          status: "idle",
          attempts: 0,
          maxAttempts: this._getVerifyMaxAttempts(),
        });
    const resolvedInstanceIndex =
      Number.isInteger(instanceIndex) && instanceIndex > 0
        ? instanceIndex
        : Math.max(1, (chat?.members || []).filter((x) => x.role === m.role).findIndex((x) => x.id === m.id) + 1);
    const liveWorkLog = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
    const lastLiveItem = liveWorkLog.length > 0 ? liveWorkLog[liveWorkLog.length - 1] : null;
    let diffStats;
    if (
      rt._diffStatsCache &&
      rt._diffStatsCache.len === liveWorkLog.length &&
      rt._diffStatsCache.lastRef === lastLiveItem &&
      rt._diffStatsCache.lastState === lastLiveItem?.state &&
      rt._diffStatsCache.lastDiff === lastLiveItem?.diffStats
    ) {
      diffStats = rt._diffStatsCache.stats;
    } else {
      diffStats = summarizeWorkLogDiffStats(liveWorkLog);
      if (this._runtimes.has(key)) {
        rt._diffStatsCache = {
          len: liveWorkLog.length,
          lastRef: lastLiveItem,
          lastState: lastLiveItem?.state,
          lastDiff: lastLiveItem?.diffStats,
          stats: diffStats,
        };
      }
    }
    return {
      ...m,
      provider: effectiveProvider,
      effectivePermissionMode,
      lastUsage: m.lastUsage || null,
      cumulativeUsage: m.cumulativeUsage || null,
      specialty: normalizeSpecialty(m.specialty),
      ownedPaths: normalizeOwnedPaths(m.ownedPaths),
      currentTask: normalizeCurrentTask(m.currentTask || m.taskSummary),
      dynamic: Boolean(m.dynamic),
      allocatedBy: String(m.allocatedBy || "").trim(),
      allocationReason: String(m.allocationReason || "").trim(),
      isolateWorktree: Boolean(m.isolateWorktree),
      instanceIndex: resolvedInstanceIndex,
      effectiveModel,
      effectiveCwd,
      runtime: {
        busy: Boolean(rt.busy),
        inTurn: Boolean(rt.inTurn),
        compacting: Boolean(rt.compacting || this._activeCompacts.has(key)),
        compactingMode: String(rt.compactingMode || this._activeCompacts.get(key)?.mode || ""),
        compactingStartedAt: Number(rt.compactingStartedAt || this._activeCompacts.get(key)?.startedAt || 0),
        startedAt: Number(rt.startedAt || 0),
        lastActivity: String(rt.lastActivity || ""),
        liveWorkLog,
        liveStreamingText: String(rt.liveStreamingText || ""),
        liveThinkingText: String(rt.liveThinkingText || ""),
        liveStreamSeq: Number(rt.liveStreamSeq || 0),
        depsWarming: Boolean(rt.depsWarming),
        activeBatchId: rt.activeBatchId || null,
        diffStats,
        pendingCount,
        pendingJobs,
        progress,
        verification,
        usage: (() => {
          const rawUsage = rt.liveUsage || m.lastUsage || null;
          if (!rawUsage || typeof rawUsage !== "object") return null;
          const ctx = Number(rawUsage.contextTokens || 0);
          const max = Number(rawUsage.contextWindowMax || 0);
          if (max > 0 && ctx > max * AUTO_COMPACT_CONTEXT_SANITY_MULTIPLIER && rawUsage.contextUsageReliable !== false) {
            return { ...rawUsage, contextUsageReliable: false };
          }
          return rawUsage;
        })(),
      },
    };
  }

  _formatChatForApi(chat, { includeTimeline = true } = {}) {
    if (!chat) return null;
    const roleOrdinals = new Map();
    const members = (chat.members || []).map((m) => {
      const nextOrdinal = (roleOrdinals.get(m.role) || 0) + 1;
      roleOrdinals.set(m.role, nextOrdinal);
      return this._formatMemberForApi(chat, m, nextOrdinal);
    });
    const busyCount = members.filter((m) => m.runtime?.busy).length;
    const effScaling = this._getEffectiveScaling(chat);
    const devs = members.filter((m) => m.role === "dev");
    const qas = members.filter((m) => m.role === "qa");
    const devBusy = devs.filter((m) => m.runtime?.busy).length;
    const devIdle = devs.filter((m) => !m.runtime?.busy && !(m.runtime?.pendingCount > 0)).length;
    const qaBusy = qas.filter((m) => m.runtime?.busy).length;
    const qaIdle = qas.filter((m) => !m.runtime?.busy && !(m.runtime?.pendingCount > 0)).length;
    const dynamicCount = members.filter((m) => m.dynamic && !m.builtin && m.role !== "moderator").length;
    const teamStats = {
      devCount: devs.length,
      devBusy,
      devIdle,
      maxDev: effScaling.maxDev,
      qaCount: qas.length,
      qaBusy,
      qaIdle,
      maxQa: effScaling.maxQa,
      dynamicCount,
      maxTotalDynamic: effScaling.maxTotalDynamic,
    };
    const rawTimeline = Array.isArray(chat.timeline) ? chat.timeline : [];
    const lastMsg = rawTimeline.length > 0 ? rawTimeline[rawTimeline.length - 1] : null;
    const resources = Array.isArray(chat.resources) ? chat.resources : [];
    const pendingQuestions = (Array.isArray(chat.pendingQuestions) ? chat.pendingQuestions : []).filter(
      (q) => q && q.status === "pending",
    );
    const previewServers = this.deps.resourceManager
      ? this.deps.resourceManager.listPreviewServers(chat.id)
      : [];
    const resourceSummary = this.deps.resourceManager
      ? this.deps.resourceManager.computeResourceSummary(chat)
      : { total: 0, docs: 0, tests: 0, testsFailed: 0, browsers: 0, evidence: 0, runningServers: 0 };
    const previewDomain =
      String(chat.previewDomain || "").trim() ||
      buildDefaultPreviewDomain(chat, {
        domainSuffix: this._config.previewDomainSuffix,
        existingDomains: this._collectActivePreviewDomains(chat.id),
      });
    const previewUrl = previewDomain ? `https://${previewDomain}` : "";
    const browserSummary = this.deps.browserBridge ? this.deps.browserBridge.getSummary(chat.id) : null;
    const activeBrowserWatches = this.deps.browserWatcher
      ? this.deps.browserWatcher.listWatches(chat.id)
      : [];
    const activeBrowserQrs = this.deps.browserQrExtractor ? this.deps.browserQrExtractor.listActiveQrs(chat.id) : [];
    const workspaceId = String(chat.workspaceId || "").trim();
    const workspace = this._resolveChatWorkspace(chat);
    const workspaceFolders = Array.isArray(workspace?.folders) ? [...workspace.folders] : [];
    const permissionMode = normalizePermissionMode(chat.permissionMode, "full_auto");
    const pendingApprovals = this.permissionGuard ? this.permissionGuard.listPending(chat.id) : [];
    const checkpoints = Array.isArray(chat.checkpoints) ? chat.checkpoints : [];
    const compactingMember =
      members.find((m) => m.runtime?.compacting && m.runtime?.compactingMode === "auto") ||
      members.find((m) => m.runtime?.compacting) ||
      null;
    const isCompacting = Boolean(compactingMember);
    const compactingMode = String(compactingMember?.runtime?.compactingMode || "");
    const compactingMemberId = String(compactingMember?.id || "");
    const compactingMemberLabel = String(compactingMember?.label || "");
    const chatUsageSummary = (() => {
      const isReliableUsage = (u) => {
        if (!u || typeof u !== "object") return false;
        if (u.contextUsageReliable === false) return false;
        const ctx = Number(u.contextTokens || 0);
        const max = Number(u.contextWindowMax || 0);
        if (max > 0 && ctx > max * AUTO_COMPACT_CONTEXT_SANITY_MULTIPLIER) return false;
        return true;
      };
      let primaryReliable = null;
      let primaryFallback = null;
      let totalInput = 0;
      let totalOutput = 0;
      let totalCached = 0;
      let totalThinking = 0;
      let totalTokens = 0;
      for (const m of members) {
        const cum = m.cumulativeUsage;
        if (cum) {
          totalInput += Number(cum.inputTokens || 0);
          totalOutput += Number(cum.outputTokens || 0);
          totalCached += Number(cum.cachedTokens || 0);
          totalThinking += Number(cum.thinkingTokens || 0);
          totalTokens += Number(cum.totalTokens || 0);
        }
        const live = m.runtime?.usage || m.lastUsage || cum;
        if (!live) continue;
        if (isReliableUsage(live)) {
          if (
            !primaryReliable ||
            Number(live.contextUsagePct || 0) > Number(primaryReliable.contextUsagePct || 0) ||
            (Number(live.contextUsagePct || 0) === Number(primaryReliable.contextUsagePct || 0) &&
              Number(live.contextTokens || 0) > Number(primaryReliable.contextTokens || 0))
          ) {
            primaryReliable = live;
          }
        } else if (
          !primaryFallback ||
          Number(live.totalTokens || 0) > Number(primaryFallback.totalTokens || 0) ||
          Number(live.contextUsagePct || 0) > Number(primaryFallback.contextUsagePct || 0)
        ) {
          primaryFallback = live;
        }
      }
      const primary = primaryReliable || primaryFallback;
      if (!primary && totalTokens === 0 && !isCompacting) return null;
      const fallbackMember = compactingMember || members.find((m) => m.role === "moderator") || members[0] || null;
      const basePrimary = primary
        ? { ...primary }
        : {
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            thinkingTokens: 0,
            totalTokens: 0,
            contextTokens: 0,
            contextWindowMax: fallbackMember
              ? this._resolveMemberContextWindowMax(fallbackMember, chat)
              : resolveContextWindowMax(""),
            contextUsagePct: 0,
            contextUsageReliable: true,
            durationMs: 0,
            ...(fallbackMember?.effectiveModel ? { model: fallbackMember.effectiveModel } : {}),
          };
      if (
        Number(basePrimary.contextWindowMax || 0) > 0 &&
        Number(basePrimary.contextTokens || 0) > Number(basePrimary.contextWindowMax) * AUTO_COMPACT_CONTEXT_SANITY_MULTIPLIER
      ) {
        basePrimary.contextUsageReliable = false;
      }
      if (basePrimary.contextUsageReliable === false && Number(basePrimary.contextTokens || 0) <= 0) {
        basePrimary.contextUsagePct = 0;
      }
      return {
        ...basePrimary,
        compacting: isCompacting,
        compactingMode,
        ...(compactingMemberId ? { compactingMemberId, compactingMemberLabel } : {}),
        cumulativeInputTokens: totalInput,
        cumulativeOutputTokens: totalOutput,
        cumulativeCachedTokens: totalCached,
        cumulativeThinkingTokens: totalThinking,
        cumulativeTotalTokens: totalTokens,
      };
    })();
    const recovery = this._formatRecoveryForApi(chat);
    const lastMessagePreview = lastMsg
      ? {
          id: lastMsg.id,
          ts: lastMsg.ts,
          author: lastMsg.sender?.label || "",
          text: String(lastMsg.text || "").replace(/\s+/g, " ").slice(0, 120),
        }
      : null;

    let lastOwnerMessageAt = 0;
    for (let i = rawTimeline.length - 1; i >= 0; i--) {
      const m = rawTimeline[i];
      if (m && (m.kind === "owner" || m.sender?.role === "owner")) {
        const ts = Number(m.ts || 0);
        if (Number.isFinite(ts) && ts > 0) {
          lastOwnerMessageAt = ts;
          break;
        }
      }
    }

    const pinned = Boolean(chat.pinned);
    const rawPinnedAt = Number(chat.pinnedAt || 0);
    const pinnedAt = pinned && Number.isFinite(rawPinnedAt) && rawPinnedAt > 0 ? rawPinnedAt : 0;

    if (!includeTimeline) {
      const {
        checkpoint: _internalCheckpoint,
        timeline: _omittedTimeline,
        resources: _omittedResources,
        questionHistory: _omittedQuestionHistory,
        ...publicMeta
      } = chat;
      return {
        ...publicMeta,
        provider: normalizeProviderId(chat.provider),
        _summary: true,
        archived: chat.status === "archived",
        pinned,
        pinnedAt,
        cwd: String(chat.defaultCwd || ""),
        timeline: [],
        timelineCount: rawTimeline.length,
        pendingQuestions,
        permissionMode,
        pendingApprovals,
        pendingPermissions: pendingApprovals,
        checkpointsCount: checkpoints.length,
        usage: chatUsageSummary,
        compacting: isCompacting,
        compactingMode,
        workspaceId,
        workspaceFolders,
        scaling: effScaling,
        teamStats,
        activeDispatch: chat.activeDispatch || null,
        recovery,
        previewDomain,
        previewUrl,
        browserSummary,
        activeBrowserWatches,
        activeBrowserQrs,
        members,
        injectedMemories: Array.isArray(chat.injectedMemories) ? chat.injectedMemories : [],
        previewServers,
        resourceSummary,
        busyCount,
        busy: busyCount > 0,
        lastMessagePreview,
        lastOwnerMessageAt,
      };
    }

    const { checkpoint: _internalCheckpoint, ...publicChat } = chat;
    return {
      ...publicChat,
      provider: normalizeProviderId(chat.provider),
      pinned,
      pinnedAt,
      timeline: stripTimelineFullOutputForApi(rawTimeline),
      pendingQuestions,
      questionHistory: Array.isArray(chat.questionHistory) ? chat.questionHistory : [],
      permissionMode,
      pendingApprovals,
      pendingPermissions: pendingApprovals,
      checkpoints,
      usage: chatUsageSummary,
      compacting: isCompacting,
      compactingMode,
      workspaceId,
      workspaceFolders,
      scaling: effScaling,
      teamStats,
      activeDispatch: chat.activeDispatch || null,
      recovery,
      previewDomain,
      previewUrl,
      browserSummary,
      activeBrowserWatches,
      activeBrowserQrs,
      members,
      resources,
      injectedMemories: Array.isArray(chat.injectedMemories) ? chat.injectedMemories : [],
      previewServers,
      resourceSummary,
      busyCount,
      busy: busyCount > 0,
      lastMessagePreview,
      lastOwnerMessageAt,
    };
  }

  serializeChat(chat, opts = {}) {
    return this._formatChatForApi(chat, opts);
  }

  formatChat(chatOrId, opts = {}) {
    const raw = typeof chatOrId === "string" ? this._getRawChat(chatOrId) : chatOrId;
    return this._formatChatForApi(raw, opts);
  }

  listChats({ includeArchived = true, includeTimeline = true } = {}) {
    return this.state.chats
      .filter((c) => includeArchived || c.status !== "archived")
      .sort(compareChatsDesc)
      .map((c) => this._formatChatForApi(c, { includeTimeline }));
  }

  getRawChatsForSearch(opts = {}) { return this._perfBridge.getRawChatsForSearch(opts); }
  getRawActiveChatsForInbox() { return this._perfBridge.getRawActiveChatsForInbox(); }
  getChat(chatId, opts = undefined) { return this._perfBridge.getFormattedChat(chatId, opts); }
  getMessageWorkLog(chatId, messageId) { return this._perfBridge.getMessageWorkLog(chatId, messageId); }
  getLazyLoaderStats() { return this._perfBridge.getLazyLoaderStats(); }
  evictColdChats(opts) { return this._perfBridge.evictColdChats(opts); }

  getRawChat(chatId) {
    return this._getRawChat(chatId);
  }

  /**
   * Return lightweight runtime snapshots for currently live (`busy || inTurn`) members
   * in a chat without cloning or serializing `chat.timeline`.
   */
  getLiveMembersForFocusSync(chatId) {
    const chat = this._getRawChat(chatId);
    if (!chat || !Array.isArray(chat.members) || chat.members.length === 0) return [];
    const roleOrdinals = new Map();
    const out = [];
    for (const m of chat.members) {
      if (!m || !m.id) continue;
      const nextOrdinal = (roleOrdinals.get(m.role) || 0) + 1;
      roleOrdinals.set(m.role, nextOrdinal);
      const rt = this._runtimes.get(this._runtimeKey(chat.id, m.id));
      if (!rt || (!rt.busy && !rt.inTurn)) continue;
      out.push(this._formatMemberForApi(chat, m, nextOrdinal));
    }
    return out;
  }

  getRawActiveChats() {
    return this.state.chats.filter((c) => c && c.status !== "archived");
  }

  _scheduleMemoryDistill(chat, reason = "milestone", { delayMs = 10000 } = {}) {
    const distiller = this.deps.memoryDistiller;
    if (!distiller || !chat?.id) return false;
    const cfg = this._memoryConfig || normalizeMemoryConfig({});
    if (!cfg.enabled) return false;
    if (reason === "archive" && !cfg.autoDistillOnArchive) return false;
    if (reason === "mr_merged" && !cfg.autoDistillOnMrMerged) return false;
    if ((reason === "batch_done" || reason === "external_reply") && !cfg.autoDistillOnBatchDone) return false;
    return distiller.scheduleDistill(chat, { reason, delayMs });
  }

  _getRawChat(chatId) {
    return this._perfBridge.getRawChat(chatId);
  }

  getSummary() {
    const activeChats = this.state.chats.filter((c) => c.status !== "archived");
    let busyMembers = 0;
    let activeMrCount = 0;
    let totalUnread = 0;
    let pendingRecoveryCount = 0;
    let resumingCount = 0;
    for (const c of activeChats) {
      totalUnread += Number(c.unreadCount || 0);
      for (const m of c.members || []) {
        if (this._runtimes.get(this._runtimeKey(c.id, m.id))?.busy) busyMembers++;
        if (m.role === "mr_review" && m.engine === "mr_gateway" && ACTIVE_MR_STATUSES.has(m.status)) activeMrCount++;
      }
      const rec = this._formatRecoveryForApi(c);
      if (rec) {
        if (rec.status === "resuming") resumingCount++;
        else if (rec.status === "pending" || rec.status === "paused" || rec.status === "failed") {
          pendingRecoveryCount++;
        }
      }
    }
    return {
      totalChats: this.state.chats.length,
      activeChats: activeChats.length,
      archivedChats: this.state.chats.length - activeChats.length,
      busyMembers,
      activeMrCount,
      totalUnread,
      pendingRecoveryCount,
      resumingCount,
      roleTemplates: Object.values(ROLE_TEMPLATES),
      scalingDefaults: this._getScalingDefaults(),
    };
  }

  getOccupiedRepoPaths(excludeOwnerId = "") {
    const paths = new Set();
    const excludeStr = String(excludeOwnerId || "");
    const excludeIsChatOnly = Boolean(excludeStr) && !excludeStr.includes(":");
    const excludeChatId = excludeStr.includes(":") ? excludeStr.split(":")[0] : excludeStr;
    for (const c of this.state.chats) {
      if (c.status === "archived") continue;
      if (excludeIsChatOnly && c.id === excludeChatId) continue;
      const sameChat = Boolean(excludeChatId) && c.id === excludeChatId;
      if (!sameChat) {
        if (c.worktree?.worktreePath && isExistingDir(c.worktree.worktreePath)) paths.add(c.worktree.worktreePath);
        else if (c.defaultCwd) paths.add(c.defaultCwd);
      }
      for (const m of c.members || []) {
        if (this._runtimeKey(c.id, m.id) === excludeStr) continue;
        if (m.worktreePath && isExistingDir(m.worktreePath)) paths.add(m.worktreePath);
        else if (m.cwd && isExistingDir(m.cwd)) paths.add(m.cwd);
      }
      for (const wtPath of collectPeerWorktreeOccupiedPaths(c, excludeStr)) paths.add(wtPath);
    }
    return paths;
  }

  getAllMrBindings() {
    const bindings = [];
    for (const c of this.state.chats) {
      if (c.status === "archived") continue;
      for (const m of c.members || []) {
        if (m.role !== "mr_review" || m.engine !== "mr_gateway" || !m.mr) continue;
        const dev = this._findPairedDev(c, m);
        const devBusy = dev ? Boolean(this._runtimes.get(this._runtimeKey(c.id, dev.id))?.busy) : false;
        bindings.push({
          chatId: c.id,
          chatTitle: c.title,
          memberId: m.id,
          memberLabel: m.label,
          key: `mr_${m.mr.repoId}_${m.mr.mrId}`,
          status: m.status,
          busy: devBusy,
          ...m.mr,
        });
      }
    }
    return bindings;
  }

  _buildChatMetaPatch(chat) {
    if (!chat) return null;
    const meta = this._formatChatForApi(chat, { includeTimeline: false });
    if (!meta) return null;
    delete meta.id;
    delete meta._summary;
    delete meta.timeline;
    delete meta.timelineCount;
    delete meta.checkpointsCount;
    if (Array.isArray(chat.checkpoints)) meta.checkpoints = chat.checkpoints;
    if (Array.isArray(chat.resources)) meta.resources = chat.resources;
    if (Array.isArray(chat.questionHistory)) meta.questionHistory = chat.questionHistory;
    return meta;
  }

  _emitChatMetaDelta(chat, patch, updatedAt = undefined) {
    if (!this._isChatLive(chat) || !patch || typeof patch !== "object") return;
    const keys = Object.keys(patch).filter((k) => k !== "timeline" && k !== "_summary" && k !== "timelineCount" && k !== "checkpointsCount" && patch[k] !== undefined);
    if (keys.length === 0) return;
    const cleanPatch = {};
    for (const k of keys) cleanPatch[k] = patch[k];
    this._emit("chat_meta_delta", {
      chatId: chat.id,
      patch: cleanPatch,
      updatedAt: updatedAt !== undefined ? updatedAt : chat.updatedAt,
    });
  }

  _emitChatUpdated(chat, opts = {}) {
    return this._perfBridge.emitChatUpdated(chat, opts);
  }

  _appendTimeline(chat, entry, { incrementUnread = false, persist = true } = {}) {
    const item = {
      ...entry,
      id: entry.id || this._nextId("msg"),
      ts: entry.ts || Date.now(),
      kind: entry.kind || "member",
    };
    if (!this._isChatLive(chat)) return item;
    chat.timeline.push(item);
    if (chat.timeline.length > MAX_CHAT_TIMELINE) {
      chat.timeline.splice(0, chat.timeline.length - MAX_CHAT_TIMELINE);
    }
    chat.updatedAt = item.ts;
    if (incrementUnread) {
      chat.unreadCount = (chat.unreadCount || 0) + 1;
    }
    this.state.chats.sort(compareChatsDesc);
    const lastMessagePreview = {
      id: item.id,
      ts: item.ts,
      author: item.sender?.label || "",
      text: String(item.text || "").replace(/\s+/g, " ").slice(0, 120),
    };
    this._emit("message_appended", {
      chatId: chat.id,
      message: item,
      updatedAt: chat.updatedAt,
      unreadCount: chat.unreadCount || 0,
      lastMessagePreview,
    });
    this._emit("chat_meta_delta", {
      chatId: chat.id,
      patch: {
        updatedAt: chat.updatedAt,
        unreadCount: chat.unreadCount || 0,
        lastMessagePreview,
        lastMessageId: item.id,
        lastMessageUpdatedAt: item.ts,
        status: chat.status,
        title: chat.title,
      },
    });
    this._emitChatUpdated(chat, { persist, deltaCovered: true });
    return item;
  }

  // MARK: - Chat Lifecycle

  createChat({
    title = "",
    workspaceId = "",
    defaultCwd = "",
    previewDomain = "",
    initialRoles = [],
    linkedSession = null,
    initialPrompt = "",
    initialAttachments = [],
    initialChatRefs = [],
    composerContexts = [],
    moderatorModel = "",
    moderatorEffort = "",
    moderatorMode = "",
    moderatorProvider = "",
    model = "",
    effort = "",
    provider = "",
    permissionMode = "",
    automationMeta = null,
    scaling = null,
    directToModerator = false,
    directToModeratorMeta = null,
    ...restCreateOptions
  } = {}) {
    const resolvedLinkedInput = linkedSession || extractPersistedLinkedSession(restCreateOptions);
    const now = Date.now();
    const cleanInitialAttachments = this._mergeAndEnrichAttachments(initialAttachments, initialChatRefs);
    const promptStr = String(initialPrompt ?? "").trim();
    const firstAtt = cleanInitialAttachments[0] || null;
    const attachmentTitleFallback = firstAtt
      ? firstAtt.kind === "chat_ref"
        ? `引用 ${String(firstAtt.title || firstAtt.name || firstAtt.chatId || "").trim().replace(/\s+/g, " ")}`.slice(0, 28)
        : String(firstAtt.name || "").trim().replace(/\s+/g, " ").slice(0, 28) || "附件协作对话"
      : "";
    const cleanTitle =
      String(title || "").trim() ||
      (promptStr ? promptStr.replace(/\s+/g, " ").slice(0, 28) : "") ||
      attachmentTitleFallback ||
      (resolvedLinkedInput?.sessionTitle ? `来自 ${resolvedLinkedInput.sessionTitle}` : "新协作对话");

    const rawWsId = String(workspaceId || "").trim();
    const wsStore = this.workspaceStore;
    const isExplicitNone = rawWsId === WORKSPACE_NONE;
    const resolvedWs = !isExplicitNone && rawWsId && typeof wsStore?.get === "function" ? wsStore.get(rawWsId) : null;
    const resolvedWorkspaceId = isExplicitNone
      ? WORKSPACE_NONE
      : rawWsId
        ? wsStore
          ? resolvedWs
            ? resolvedWs.id
            : ""
          : rawWsId
        : "";
    let resolvedDefaultCwd = String(defaultCwd || "").trim();
    if (!resolvedDefaultCwd && resolvedWs?.folders?.length > 0) {
      resolvedDefaultCwd = resolvedWs.folders[0];
    }

    const explicitChatProvider = String(provider || "").trim();
    const effectiveChatProvider = explicitChatProvider
      ? normalizeProviderId(explicitChatProvider)
      : this._resolveDefaultChatProvider();
    const effectiveModProvider = normalizeProviderId(moderatorProvider || effectiveChatProvider);
    const inheritWsDefaults = effectiveModProvider === DEFAULT_PROVIDER_ID;
    const effectiveModModel = String(
      moderatorModel || model || (inheritWsDefaults ? resolvedWs?.defaultModel : "") || "",
    ).trim();
    const effectiveModEffort = String(
      moderatorEffort || effort || (inheritWsDefaults ? resolvedWs?.defaultEffort : "") || "",
    ).trim();
    const effectivePermissionMode = normalizePermissionMode(
      permissionMode || resolvedWs?.defaultPermissionMode || "full_auto",
      "full_auto",
    );

    const mod = this._createModeratorMember({
      model: effectiveModModel,
      effort: effectiveModEffort,
      mode: moderatorMode,
      provider: effectiveModProvider,
    });
    const chatId = this._nextId("chat");
    const existingDomains = this._collectActivePreviewDomains();
    let resolvedDomain;
    if (previewDomain && String(previewDomain).trim()) {
      resolvedDomain = normalizePreviewDomain(previewDomain, this._config.previewDomainSuffix);
      if (existingDomains.has(resolvedDomain.toLowerCase())) {
        const err = new Error(`预览域名已被其他活跃对话占用: ${resolvedDomain}`);
        err.statusCode = 409;
        throw err;
      }
    } else {
      resolvedDomain = buildDefaultPreviewDomain(
        { id: chatId, title: cleanTitle },
        { domainSuffix: this._config.previewDomainSuffix, existingDomains },
      );
    }

    const initialComposerContexts = Array.isArray(composerContexts)
      ? composerContexts.filter((c) => c && typeof c === "object")
      : [];
    const projInfo = this._resolveChatProject(resolvedDefaultCwd);
    const chat = {
      id: chatId,
      title: cleanTitle,
      status: "active",
      pinned: false,
      pinnedAt: 0,
      workspaceId: resolvedWorkspaceId,
      defaultCwd: resolvedDefaultCwd,
      projectId: projInfo.projectId,
      projectLabel: projInfo.projectLabel,
      provider: effectiveChatProvider,
      permissionMode: effectivePermissionMode,
      previewDomain: resolvedDomain,
      worktree: null,
      ...(automationMeta && typeof automationMeta === "object"
        ? { automationMeta: { ...automationMeta }, isAutomation: true }
        : {}),
      linkedSession: normalizeLinkedSession(resolvedLinkedInput),
      scaling: normalizeScalingOverride(scaling),
      activeDispatch: null,
      checkpoint: null,
      checkpoints: [],
      unreadCount: 0,
      createdAt: now,
      updatedAt: now,
      members: [mod],
      timeline: [],
      resources: [],
      pendingQuestions: [],
      questionHistory: [],
    };

    this.state.chats.unshift(chat);
    this.state.chats.sort(compareChatsDesc);
    this._chatById.set(chat.id, chat);
    this._perfBridge.registerChat(chat);

    // Optional initial roles (e.g., ["dev", "qa"] or structured objects)
    const invitedAsync = [];
    for (const rawRole of Array.isArray(initialRoles) ? initialRoles : []) {
      const spec = typeof rawRole === "string" ? { role: rawRole } : { ...rawRole };
      if (!spec?.role || spec.role === "moderator") continue;
      if (!spec.provider && effectiveChatProvider !== DEFAULT_PROVIDER_ID) {
        spec.provider = effectiveChatProvider;
      }
      if (spec.role === "mr_review") {
        invitedAsync.push(this.inviteMember(chat.id, spec, { silent: true }).catch(() => {}));
      } else {
        this._addAgyMemberSync(chat, spec);
      }
    }

    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
      text:
        `已创建协作对话「${chat.title}」` +
        (chat.linkedSession?.sessionId
          ? `（关联外部会话：${chat.linkedSession.sessionTitle || chat.linkedSession.sessionId}）`
          : "") +
        `，群内成员：${chat.members.map((m) => m.label).join("、")}`,
    });

    const formattedCreated = this._formatChatForApi(chat);
    this._emit("chat_created", {
      chat: formattedCreated,
      summary: this._formatChatForApi(chat, { includeTimeline: false }),
    });
    this._emitHookEvent("session.created", {
      chatId: chat.id,
      title: chat.title,
      projectId: chat.projectId || "",
      projectLabel: chat.projectLabel || "",
      provider: effectiveChatProvider,
    });

    if (promptStr || cleanInitialAttachments.length > 0 || initialComposerContexts.length > 0) {
      const kick = () => {
        if (directToModerator) {
          if (!promptStr) return Promise.resolve(null);
          return Promise.resolve(
            this._deliverExternalTriggerToModerator(chat, promptStr, directToModeratorMeta || {}),
          ).catch((err) => {
            this.logger.error?.(`[collab] initialPrompt failed for ${chat.id}: ${err.message}`);
          });
        }
        return Promise.resolve(
          this.sendOwnerMessage(chat.id, promptStr, {
            attachments: cleanInitialAttachments,
            composerContexts: initialComposerContexts,
            mode: mod.mode,
          }),
        ).catch((err) => {
          this.logger.error?.(`[collab] initialPrompt failed for ${chat.id}: ${err.message}`);
        });
      };
      if (invitedAsync.length > 0) {
        void Promise.allSettled(invitedAsync).then(kick);
      } else {
        void kick();
      }
    } else if (this.sessionPoolManager && !this._usesCustomSessionFactory) {
      void this.hintWarmWorkspace({
        chatId: chat.id,
        workspaceId: chat.workspaceId,
        cwd: resolvedDefaultCwd,
        provider: effectiveModProvider,
        model: effectiveModModel || this.getEffectiveModel(mod, chat),
        effort: effectiveModEffort,
        permissionMode: effectivePermissionMode,
        count: 1,
      });
    }

    return this._formatChatForApi(chat);
  }

  updateChat(chatId, patch = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) throw new Error(`协作对话不存在: ${chatId}`);
    const prevDefaultCwd = String(chat.defaultCwd || "");
    const prevWorkspaceId = String(chat.workspaceId || "");
    const wasPinned = Boolean(chat.pinned);
    const hasExplicitDefaultCwd = typeof patch.defaultCwd === "string";
    const hasNonPinPatch =
      (typeof patch.title === "string" && Boolean(patch.title.trim())) ||
      hasExplicitDefaultCwd ||
      patch.workspaceId !== undefined ||
      patch.permissionMode !== undefined ||
      patch.previewDomain !== undefined ||
      patch.status === "active" ||
      patch.status === "archived" ||
      patch.scaling !== undefined ||
      Boolean(extractPersistedLinkedSession(patch)) ||
      (patch.autoReplyOnComplete !== undefined && Boolean(chat.linkedSession));
    const isPinOnlyPatch = typeof patch.pinned === "boolean" && !hasNonPinPatch;
    if (typeof patch.title === "string" && patch.title.trim()) {
      chat.title = patch.title.trim();
    }
    if (hasExplicitDefaultCwd) {
      chat.defaultCwd = patch.defaultCwd.trim();
      const proj = this._resolveChatProject(chat.defaultCwd);
      chat.projectId = proj.projectId;
      chat.projectLabel = proj.projectLabel;
    }
    if (patch.workspaceId !== undefined) {
      const rawWsId = String(patch.workspaceId || "").trim();
      const wsStore = this.deps?.workspaceStore || null;
      if (rawWsId === WORKSPACE_NONE) {
        chat.workspaceId = WORKSPACE_NONE;
      } else if (!rawWsId) {
        const hadExplicitWs = Boolean(prevWorkspaceId && prevWorkspaceId !== WORKSPACE_NONE);
        const mod = (chat.members || []).find((m) => m.role === "moderator") || chat.members?.[0] || null;
        const candidateCwd = String(chat.defaultCwd || mod?.cwd || "").trim();
        const matchesAnyWsByCwd = Boolean(
          candidateCwd &&
            typeof wsStore?.findMatchingWorkspace === "function" &&
            wsStore.findMatchingWorkspace(candidateCwd),
        );
        chat.workspaceId = hadExplicitWs || matchesAnyWsByCwd ? WORKSPACE_NONE : "";
      } else if (wsStore && typeof wsStore.get === "function") {
        const targetWs = wsStore.get(rawWsId);
        if (!targetWs) {
          const err = new Error(`工作区不存在: ${rawWsId}`);
          err.statusCode = 404;
          throw err;
        }
        chat.workspaceId = targetWs.id;
        const hasExplicitCwd = typeof patch.defaultCwd === "string";
        if (!hasExplicitCwd && !String(chat.defaultCwd || "").trim() && targetWs.folders?.length > 0) {
          chat.defaultCwd = targetWs.folders[0];
        }
      } else {
        chat.workspaceId = rawWsId;
      }
    }
    if (patch.previewDomain !== undefined) {
      const normalized = normalizePreviewDomain(patch.previewDomain, this._config.previewDomainSuffix);
      const existingDomains = this._collectActivePreviewDomains(chat.id);
      if (existingDomains.has(normalized.toLowerCase())) {
        const err = new Error(`预览域名已被其他活跃对话占用: ${normalized}`);
        err.statusCode = 409;
        throw err;
      }
      chat.previewDomain = normalized;
    }
    if (patch.permissionMode !== undefined) {
      const nextPerm = String(patch.permissionMode || "").trim().toLowerCase();
      if (!PERMISSION_MODES.includes(nextPerm)) {
        const err = new Error(`无效的权限模式: ${patch.permissionMode}（仅支持 readonly | safe_auto | full_auto）`);
        err.statusCode = 400;
        throw err;
      }
      if (chat.permissionMode !== nextPerm) {
        const prevPerm = normalizePermissionMode(chat.permissionMode, "full_auto");
        chat.permissionMode = nextPerm;
        this._recycleIdleChatSessions(chat);
        this._emit("permission_mode_changed", { chatId: chat.id, mode: nextPerm, previousMode: prevPerm });
      }
    }
    if (patch.status === "active" || patch.status === "archived") {
      const prevStatus = chat.status;
      chat.status = patch.status;
      if (patch.status === "archived") {
        chat.pinned = false;
        chat.pinnedAt = 0;
        chat.checkpoint = null;
        if (Array.isArray(chat.pendingQuestions) && chat.pendingQuestions.length > 0) {
          for (const pq of chat.pendingQuestions) {
            if (pq && pq.status === "pending") {
              this._archiveQuestionRecord(chat, pq, "dismissed", { reason: "对话已归档" });
            }
          }
          chat.pendingQuestions = [];
        }
        for (const m of chat.members || []) {
          if (m.engine === "agy" && m.status === "interrupted") m.status = "idle";
        }
        this.deps.browserWatcher?.cancelWatchesForChat?.(chat.id, { reason: "chat_archived" });
        this._autoReflowState.clearChat(chat.id);
        void this.deps.lockedUseManager?.releaseLeasesByOwner?.({ chatId: chat.id, reason: "chat_closed" })?.catch?.(() => {});
        void this._releaseChatResources(chat, { cleanupWorktree: true });
        if (prevStatus !== "archived") {
          this._scheduleMemoryDistill(chat, "archive", { delayMs: 500 });
        }
      }
    }
    if (typeof patch.pinned === "boolean") {
      if (patch.pinned && chat.status !== "archived") {
        const existingPinnedAt = Number(chat.pinnedAt || 0);
        chat.pinned = true;
        chat.pinnedAt =
          wasPinned && Number.isFinite(existingPinnedAt) && existingPinnedAt > 0
            ? Math.trunc(existingPinnedAt)
            : Date.now();
      } else {
        chat.pinned = false;
        chat.pinnedAt = 0;
      }
    }
    if (patch.scaling !== undefined) {
      if (patch.scaling === null) {
        chat.scaling = null;
      } else {
        const nextOverride = normalizeScalingOverride(patch.scaling);
        if (nextOverride) {
          chat.scaling = { ...(chat.scaling || {}), ...nextOverride };
        }
      }
    }
    const linkedPatch = extractPersistedLinkedSession(patch);
    if (linkedPatch) {
      chat.linkedSession = normalizeLinkedSession({
        ...(chat.linkedSession || {}),
        ...linkedPatch,
      });
    } else if (patch.autoReplyOnComplete !== undefined && chat.linkedSession) {
      chat.linkedSession.autoReplyOnComplete = Boolean(patch.autoReplyOnComplete);
    }
    const defaultCwdChanged = String(chat.defaultCwd || "") !== prevDefaultCwd;
    const workspaceChanged = String(chat.workspaceId || "") !== prevWorkspaceId;
    let worktreeDetached = false;
    if (chat.worktree?.worktreePath && (hasExplicitDefaultCwd || defaultCwdChanged || workspaceChanged)) {
      const staleWtMissing = !isExistingDir(chat.worktree.worktreePath, { bypassCache: true });
      const nextCwdDiffersFromWt =
        (hasExplicitDefaultCwd || defaultCwdChanged) &&
        (!chat.defaultCwd || !isSameNormalizedPath(chat.defaultCwd, chat.worktree.worktreePath));
      if (staleWtMissing || nextCwdDiffersFromWt) {
        const oldWt = chat.worktree;
        chat.worktree = null;
        worktreeDetached = true;
        if (oldWt.owned && oldWt.worktreePath) {
          const usingMembers = (chat.members || []).filter(
            (m) => m.worktreePath && isSameNormalizedPath(m.worktreePath, oldWt.worktreePath),
          );
          if (usingMembers.length > 0) {
            if (!usingMembers.some((m) => m.ownedWorktree)) {
              usingMembers[0].ownedWorktree = true;
            }
          } else if (!staleWtMissing && this.deps.worktreeManager) {
            const anyInTurn = (chat.members || []).some(
              (m) => this._runtimes.get(this._runtimeKey(chat.id, m.id))?.inTurn,
            );
            if (!anyInTurn) {
              void this.deps.worktreeManager
                .cleanupWorktree({
                  worktreePath: oldWt.worktreePath,
                  repoPath: oldWt.repoPath,
                  ownedWorktree: true,
                  ownerKey: chat.id,
                })
                .catch(() => {});
            }
          }
        }
      }
    }
    if (defaultCwdChanged || workspaceChanged || worktreeDetached) {
      this._recycleIdleChatSessions(chat);
    }
    if (!isPinOnlyPatch) {
      chat.updatedAt = Date.now();
    }
    this.state.chats.sort(compareChatsDesc);
    this._emitChatUpdated(chat);
    return this._formatChatForApi(chat);
  }

  markChatRead(chatId) {
    const chat = this._getRawChat(chatId);
    if (!chat) return null;
    if (chat.unreadCount !== 0) {
      chat.unreadCount = 0;
      this._emitChatMetaDelta(chat, { unreadCount: 0 }, chat.updatedAt);
      this._emitChatUpdated(chat, { deltaCovered: true });
    }
    return this._formatChatForApi(chat);
  }

  async deleteChat(chatId, { cleanupWorktree = true } = {}) {
    const idx = this.state.chats.findIndex((c) => c.id === chatId);
    if (idx < 0) return false;
    // Remove synchronously before any await so concurrent create/delete cannot shift splice index
    // and in-flight turns/callbacks immediately see the chat as non-live and never resurrect its file.
    const [chat] = this.state.chats.splice(idx, 1);
    const agySnap = this._agyCleaner.snapshotChatForDelete(chat);
    this._chatById.delete(chatId);
    this._dirtyChatIds.delete(chatId);
    this.deps.browserWatcher?.cancelWatchesForChat?.(chatId, { reason: "chat_deleted" });
    this.deps.browserBridge?.clearChat?.(chatId);
    this.asyncCheckpointScheduler?.cancel?.(chatId);
    this._contextDelta.resetChat(chatId);
    this._autoReflowState.clearChat(chatId);
    try {
      this.permissionGuard?.cancelChatApprovals?.(chatId, "协作对话已删除");
      this.permissionGuard?.clearSessionRules?.(chatId);
    } catch {}
    try {
      this.checkpointManager?.pruneChat?.(chatId);
    } catch {}
    try {
      this.chatStore.deleteChat(chatId);
    } catch (err) {
      this.logger.warn?.(`[collab] failed to delete persisted chat ${chatId}: ${err.message}`);
    }
    this._perfBridge.unregisterChat(chatId);
    await this._perfBridge.cleanupDeletedChatResources(chatId);
    await this._releaseChatResources(chat, { cleanupWorktree, skipDropWarm: true });
    this._agyCleaner.finalizeDelete(agySnap, chat);
    try { await this.deps.lockedUseManager?.releaseLeasesByOwner?.({ chatId, reason: "chat_closed" }); } catch {}
    this._emit("chat_removed", { chatId });
    return true;
  }

  async _releaseChatResources(chat, { cleanupWorktree = true, skipDropWarm = false } = {}) {
    this._supersedeActiveBatchesForChat(chat.id, { persist: false });
    this._contextDelta.resetChat(chat.id);
    this.asyncCheckpointScheduler?.cancel?.(chat.id);
    const worktreeCleanups = [];
    let clearedAnyWorktreeRef = false;
    for (const m of chat.members || []) {
      const key = this._runtimeKey(chat.id, m.id);
      const q = this._queues.get(key);
      if (Array.isArray(q) && q.length > 0) {
        const dropped = q.splice(0, q.length);
        for (const j of dropped) {
          try {
            j.resolve?.({ aborted: true, deleted: true });
          } catch {}
        }
      }
      this._queues.delete(key);
      const s = this._sessions.get(key);
      if (s) {
        this._sessions.delete(key);
        await this._closeOrReleaseSessionAndWait(s, { conversationId: m.conversationId, reusable: false, immediate: true });
      }
      if (!skipDropWarm) this._dropWarmSessionForMember(m);
      const pAbort = this._providerAborts.get(key);
      if (pAbort) {
        this._providerAborts.delete(key);
        try {
          pAbort.abort("协作对话已释放");
        } catch {}
      }
      this._runtimes.delete(key);
      this._resetMemberPromptState(key);
      if (cleanupWorktree && m.ownedWorktree && m.worktreePath && this.deps.worktreeManager) {
        const wtPath = m.worktreePath;
        const repoPath = m.repoPath || "";
        worktreeCleanups.push(
          this.deps.worktreeManager
            .cleanupWorktree({
              worktreePath: wtPath,
              repoPath,
              ownedWorktree: true,
              ownerKey: key,
            })
            .then((cleaned) => {
              if (cleaned || !isExistingDir(wtPath, { bypassCache: true })) {
                if (this._clearWorktreeReferences(chat, wtPath, { targetMembers: [m], fallbackRepoPath: repoPath })) {
                  clearedAnyWorktreeRef = true;
                }
              }
            }),
        );
      }
    }
    if (cleanupWorktree && chat.worktree?.owned && chat.worktree.worktreePath && this.deps.worktreeManager) {
      const wtPath = chat.worktree.worktreePath;
      const repoPath = chat.worktree.repoPath || "";
      worktreeCleanups.push(
        this.deps.worktreeManager
          .cleanupWorktree({
            worktreePath: wtPath,
            repoPath,
            ownedWorktree: true,
            ownerKey: chat.id,
          })
          .then((cleaned) => {
            if (cleaned || !isExistingDir(wtPath, { bypassCache: true })) {
              if (this._clearWorktreeReferences(chat, wtPath, { fallbackRepoPath: repoPath })) {
                clearedAnyWorktreeRef = true;
              }
            }
          }),
      );
    }
    if (cleanupWorktree && this.deps.worktreeManager) {
      for (const entry of collectCleanupPeerWorktrees(chat)) {
        worktreeCleanups.push(
          this.deps.worktreeManager.cleanupWorktree(entry).then((cleaned) => {
            if ((cleaned || !isExistingDir(entry.worktreePath, { bypassCache: true })) && clearPeerWorktreeRef(chat, entry.worktreePath)) clearedAnyWorktreeRef = true;
          }),
        );
      }
    }
    if (this.deps.resourceManager?.stopAllForChat) {
      worktreeCleanups.push(this.deps.resourceManager.stopAllForChat(chat.id));
    }
    await Promise.allSettled(worktreeCleanups);
    if (clearedAnyWorktreeRef && this._isChatLive(chat)) {
      this._persistChat(chat);
    }
  }

  // MARK: - Member Management (Multi-Instance Roles)

  _computeUniqueMemberLabel(chat, { role, desiredLabel = "", specialty = "", cwd = "", mrId = "", repoName = "" }) {
    const tpl = ROLE_TEMPLATES[role] || ROLE_TEMPLATES.custom;
    const preserveBang = role === "mr_review";
    const cleanDesired = sanitizeMemberLabel(desiredLabel, { preserveBang });
    const base = cleanDesired || tpl.label;
    const existingLabels = new Set((chat.members || []).map((m) => String(m.label || "").toLowerCase()));
    const sameRoleCount = (chat.members || []).filter((m) => m.role === role).length;

    if (cleanDesired) {
      if (!existingLabels.has(cleanDesired.toLowerCase())) {
        return cleanDesired;
      }
      for (let n = 2; n < 100; n++) {
        const cand = `${cleanDesired}-${n}`;
        if (!existingLabels.has(cand.toLowerCase())) return cand;
      }
    }

    if (role !== "mr_review" && specialty) {
      const seg = buildSpecialtyLabelSegment(specialty);
      if (seg) {
        const cand = `${tpl.label}·${seg}`;
        if (!existingLabels.has(cand.toLowerCase())) return cand;
        for (let n = 2; n < 100; n++) {
          const numbered = `${cand}-${n}`;
          if (!existingLabels.has(numbered.toLowerCase())) return numbered;
        }
      }
    }

    if (sameRoleCount === 0 && !existingLabels.has(base.toLowerCase())) {
      return base;
    }

    if (role === "mr_review" && mrId) {
      const cand1 = `MR评审·!${mrId}`;
      if (!existingLabels.has(cand1.toLowerCase())) return cand1;
      if (repoName) {
        const cleanRepo = sanitizeMemberLabel(repoName);
        const cand2 = `MR评审·${cleanRepo || repoName}!${mrId}`;
        if (!existingLabels.has(cand2.toLowerCase())) return cand2;
      }
    }

    if (cwd) {
      const dirBase = sanitizeMemberLabel(path.basename(cwd));
      if (dirBase) {
        const cand = `${base}·${dirBase}`;
        if (!existingLabels.has(cand.toLowerCase())) return cand;
      }
    }

    for (let n = 2; n < 100; n++) {
      const cand = `${base}-${n}`;
      if (!existingLabels.has(cand.toLowerCase())) return cand;
    }
    return `${base}-${Date.now() % 1000}`;
  }

  _addAgyMemberSync(chat, spec = {}) {
    const role = ROLE_TEMPLATES[spec.role] ? spec.role : "custom";
    const tpl = ROLE_TEMPLATES[role];
    const cwd = String(spec.cwd || "").trim();
    const specialty = normalizeSpecialty(spec.specialty);
    const ownedPaths = normalizeOwnedPaths(spec.ownedPaths);
    const currentTask = normalizeCurrentTask(spec.currentTask || spec.taskSummary);
    const label = this._computeUniqueMemberLabel(chat, {
      role,
      desiredLabel: spec.label || spec.name || "",
      specialty,
      cwd,
    });
    const lastMsg = chat.timeline[chat.timeline.length - 1];
    const ws = this._resolveChatWorkspace(chat);
    const memberProvider = normalizeProviderId(spec.provider || chat?.provider);
    const inheritWsDefaults = memberProvider === DEFAULT_PROVIDER_ID;
    const member = {
      id: this._nextId("mem"),
      role,
      label,
      roleTag: String(spec.roleTag || (role === "custom" ? label : tpl.roleTag)),
      builtin: false,
      engine: "agy",
      provider: memberProvider,
      model: String(spec.model || (inheritWsDefaults ? ws?.defaultModel : "") || "").trim(),
      effort: normalizeEffort(spec.effort || (inheritWsDefaults ? ws?.defaultEffort : "") || ""),
      mode: normalizeMode(spec.mode),
      ...(spec.permissionMode ? { permissionMode: normalizePermissionMode(spec.permissionMode, "full_auto") } : {}),
      cwd,
      worktreePath: String(spec.worktreePath || "").trim(),
      repoPath: String(spec.repoPath || "").trim(),
      ownedWorktree: Boolean(spec.ownedWorktree),
      specialty,
      ownedPaths,
      currentTask,
      dynamic: Boolean(spec.dynamic),
      allocatedBy: String(spec.allocatedBy || "").trim(),
      allocationReason: String(spec.allocationReason || spec.reason || "").trim().slice(0, 240),
      isolateWorktree: Boolean(spec.isolateWorktree),
      systemPrompt: String(spec.systemPrompt || "").trim(),
      conversationId: "",
      lastSeenMsgId: lastMsg?.id || "",
      lastUsage: null,
      cumulativeUsage: null,
      compactedSummary: "",
      injectedCapabilityPacks: [],
      injectedMemoryIds: [],
      status: "idle",
      createdAt: Date.now(),
    };
    chat.members.push(member);
    return member;
  }

  _isMemberIdle(chatId, memberId) {
    const key = this._runtimeKey(chatId, memberId);
    const rt = this._runtimes.get(key);
    const q = this._queues.get(key);
    const chat = this._getRawChat(chatId);
    const member = chat?.members?.find((m) => m.id === memberId);
    if (member?.status === "interrupted") return false;
    return !rt?.busy && !rt?.inTurn && (!Array.isArray(q) || q.length === 0);
  }

  _checkRoleSpawnCap(chat, role, { bypassCap = false, isAllocateRoles = false } = {}) {
    if (bypassCap) return { allowed: true, code: "", reason: "" };
    const eff = this._getEffectiveScaling(chat);
    const sameRoleCount = (chat.members || []).filter((m) => m.role === role).length;
    const dynamicCount = (chat.members || []).filter(
      (m) => m.dynamic && !m.builtin && m.role !== "moderator",
    ).length;

    if (!eff.enabled) {
      if (isAllocateRoles) {
        return { allowed: false, code: "scaling_disabled", reason: "动态扩容已关闭，仅允许复用已有成员" };
      }
      if ((role === "dev" || role === "qa") && sameRoleCount >= 1) {
        return { allowed: false, code: "scaling_disabled", reason: "动态扩容已关闭，禁止新增同类型多实例" };
      }
    }
    if (role === "dev" && sameRoleCount >= eff.maxDev) {
      return { allowed: false, code: "role_cap", reason: `研发角色人数已达上限 (${eff.maxDev})` };
    }
    if (role === "qa" && sameRoleCount >= eff.maxQa) {
      return { allowed: false, code: "role_cap", reason: `测试角色人数已达上限 (${eff.maxQa})` };
    }
    if (dynamicCount >= eff.maxTotalDynamic) {
      return { allowed: false, code: "total_cap", reason: `动态分配角色总数已达上限 (${eff.maxTotalDynamic})` };
    }
    return { allowed: true, code: "", reason: "" };
  }

  _findReusableIdleMember(
    chat,
    { role, label = "", specialty = "", ownedPaths = [], cwd = "", provider = "", excludeIds = null } = {},
  ) {
    return selectReusableIdleMember(chat.members, {
      role,
      label,
      specialty,
      ownedPaths,
      cwd,
      provider,
      excludeIds,
      isMemberIdle: (memberId) => this._isMemberIdle(chat.id, memberId),
      getMemberCwd: (m) => this.getEffectiveCwd(chat, m),
      sanitizeLabel: sanitizeMemberLabel,
      normalizeSpecialty,
      normalizeProvider: normalizeProviderId,
    });
  }

  _getMemberLoad(chatId, memberId) {
    const key = this._runtimeKey(chatId, memberId);
    const rt = this._runtimes.get(key);
    const qLen = (this._queues.get(key) || []).length;
    return (rt?.busy || rt?.inTurn ? 1 : 0) + qLen;
  }

  _findLeastLoadedMember(
    chat,
    { role, label = "", specialty = "", ownedPaths = [], cwd = "", provider = "", extraLoad = null, excludeIds = null } = {},
  ) {
    return selectLeastLoadedMember(chat.members, {
      role,
      label,
      specialty,
      ownedPaths,
      cwd,
      provider,
      extraLoad,
      excludeIds,
      getMemberCwd: (m) => this.getEffectiveCwd(chat, m),
      getMemberLoad: (m) => this._getMemberLoad(chat.id, m.id),
      sanitizeLabel: sanitizeMemberLabel,
      normalizeSpecialty,
      normalizeProvider: normalizeProviderId,
    });
  }

  async inviteMember(
    chatId,
    spec = {},
    { silent = false, invitedBy = "我", allocatedBy = "", bypassCap, onEnqueueTurn = null } = {},
  ) {
    const chat = this._getRawChat(chatId);
    if (!chat) throw new Error(`协作对话不存在: ${chatId}`);

    const role = ROLE_TEMPLATES[spec.role] ? spec.role : "custom";
    if (role === "moderator") {
      throw new Error("每个协作对话已内置唯一的「主管理」");
    }

    if (role === "mr_review") {
      return this._inviteMrReviewMember(chat, spec, { silent, invitedBy, onEnqueueTurn });
    }

    const effectiveBypass = bypassCap !== undefined ? Boolean(bypassCap) : invitedBy === "我";
    const specialty = normalizeSpecialty(spec.specialty);
    const ownedPaths = normalizeOwnedPaths(spec.ownedPaths);
    const currentTask = normalizeCurrentTask(spec.currentTask || spec.taskSummary || spec.initialMessage || "");
    const dispatchInitialTurn = (targetMember, triggerText) => {
      const enqueueOpts = {
        triggerPrompt: triggerText,
        fromLabel: invitedBy,
        isAutoHandoff: invitedBy !== "我",
      };
      if (typeof onEnqueueTurn === "function") {
        return onEnqueueTurn(targetMember, enqueueOpts) !== false;
      }
      void this._enqueueMemberTurn(chat.id, targetMember.id, enqueueOpts).catch((err) => {
        this.logger.error?.(`[collab] initialMessage for ${targetMember.label} failed: ${err.message}`);
      });
      return true;
    };

    if (spec.reuseIdle === true) {
      const reusable = this._findReusableIdleMember(chat, {
        role,
        label: spec.label || spec.name || "",
        specialty,
        ownedPaths,
        cwd: spec.cwd || "",
        provider: spec.provider || "",
      });
      if (reusable) {
        if (specialty) reusable.specialty = specialty;
        if (ownedPaths.length > 0) reusable.ownedPaths = ownedPaths;
        if (currentTask) reusable.currentTask = currentTask;
        if (spec.allocationReason || spec.reason) {
          reusable.allocationReason = String(spec.allocationReason || spec.reason).trim().slice(0, 240);
        }
        chat.updatedAt = Date.now();
        this._emitChatUpdated(chat);
        let enqueued = false;
        if (spec.initialMessage && String(spec.initialMessage).trim()) {
          enqueued = dispatchInitialTurn(reusable, String(spec.initialMessage).trim());
        }
        return {
          chat: this._formatChatForApi(chat),
          member: this._formatMemberForApi(chat, reusable),
          reused: true,
          enqueued,
        };
      }
    }

    const capCheck = this._checkRoleSpawnCap(chat, role, { bypassCap: effectiveBypass, isAllocateRoles: false });
    if (!capCheck.allowed) {
      throw new Error(capCheck.reason);
    }

    const isDynamic = spec.dynamic !== undefined ? Boolean(spec.dynamic) : invitedBy !== "我";
    const resolvedAllocatedBy =
      String(allocatedBy || spec.allocatedBy || "").trim() || (invitedBy === "我" ? "owner" : invitedBy);

    const member = this._addAgyMemberSync(chat, {
      ...spec,
      specialty,
      ownedPaths,
      currentTask,
      dynamic: isDynamic,
      allocatedBy: resolvedAllocatedBy,
    });
    chat.updatedAt = Date.now();
    if (!silent) {
      const specSuffix = member.specialty ? ` · ${member.specialty}` : "";
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: `${invitedBy} 拉入「${member.label}」（${member.roleTag}${specSuffix}）加入协作群`,
        ...(isDynamic
          ? {
              meta: {
                eventType: "member_spawned",
                memberId: member.id,
                memberLabel: member.label,
                role: member.role,
                specialty: member.specialty,
                ownedPaths: member.ownedPaths,
                reason: member.allocationReason,
              },
            }
          : {}),
      });
    } else {
      this._emitChatUpdated(chat);
    }

    let enqueued = false;
    if (spec.initialMessage && String(spec.initialMessage).trim()) {
      enqueued = dispatchInitialTurn(member, String(spec.initialMessage).trim());
    }

    return {
      chat: this._formatChatForApi(chat),
      member: this._formatMemberForApi(chat, member),
      reused: false,
      enqueued,
    };
  }

  inviteRole(chatId, spec = {}, opts = {}) {
    return this.inviteMember(chatId, spec, opts);
  }

  async _inviteMrReviewMember(chat, spec = {}, { silent = false, invitedBy = "我", onEnqueueTurn = null } = {}) {
    const mrGateway = this.deps.mrGateway;
    const mrSpec = spec.mr && typeof spec.mr === "object" ? { ...spec, ...spec.mr } : spec;
    const parsed = parseGenericReviewInput(mrSpec, this.pluginHost);

    const rawMode = String(mrSpec.reviewMode || mrSpec.mrReviewMode || "").trim().toLowerCase();
    const isExplicitPeer =
      rawMode === "peer_review" ||
      rawMode === "peer" ||
      rawMode === "review_others" ||
      rawMode === "review_peer" ||
      rawMode === "reviewer" ||
      String(mrSpec.engine || "").trim().toLowerCase() === "agy";
    const isExplicitGateway =
      rawMode === "author_gateway" ||
      rawMode === "gateway" ||
      rawMode === "author" ||
      rawMode === "my_mr" ||
      rawMode === "track" ||
      Boolean(mrSpec.assignedByDispatcher);

    // If no MR ID is provided at all and not explicitly asking for gateway mode, spawn peer_review AI reviewer!
    if (isExplicitPeer || (!isExplicitGateway && (!parsed.repoId || !parsed.mrId))) {
      return this._invitePeerMrReviewer(chat, mrSpec, {
        parsed,
        detail: {},
        reviewAuthor: String(mrSpec.author || "").trim(),
        silent,
        invitedBy,
        onEnqueueTurn,
      });
    }

    if (!parsed.repoId || !parsed.mrId) {
      throw new Error("拉入「MR 评审（跟踪本人 PR/MR）」网关角色时请提供有效的评审链接（含 mrId 与 repoId）或 repoId + mrId");
    }

    let detail = mrSpec.prefetchedDetail && typeof mrSpec.prefetchedDetail === "object" ? mrSpec.prefetchedDetail : {};
    if (!mrSpec.prefetchedDetail && mrGateway) {
      try {
        detail = await mrGateway.fetchMrDetail(parsed.repoId, parsed.mrId);
      } catch (err) {
        if (!mrSpec.sourceBranch) {
          this.logger.warn?.(`[collab] fetchMrDetail failed for !${parsed.mrId}: ${err.message}`);
        }
      }
    }

    const reviewAuthor = formatReviewAuthor(detail) || String(mrSpec.author || "").trim();
    const ownerAccount = {
      myUserName: this.deps.bridge?.filter?.myUserName || this.deps.getRawConfig?.()?.account?.myUserName || "",
      myDisplayName: this.deps.bridge?.filter?.myDisplayName || this.deps.getRawConfig?.()?.account?.myDisplayName || "",
    };
    const hasOwnerIdentity = Boolean(ownerAccount.myUserName || ownerAccount.myDisplayName);
    const isOthersMr =
      !isExplicitGateway &&
      Boolean(reviewAuthor) &&
      hasOwnerIdentity &&
      !isAuthorMatchingAccount(reviewAuthor, ownerAccount);

    if (isOthersMr) {
      return this._invitePeerMrReviewer(chat, mrSpec, { parsed, detail, reviewAuthor, silent, invitedBy, onEnqueueTurn });
    }

    // Deduplicate same MR already bound in this chat (gateway mode)
    const existingInChat = chat.members.find(
      (m) =>
        m.role === "mr_review" &&
        m.engine === "mr_gateway" &&
        String(m.mr?.repoId) === String(parsed.repoId) &&
        String(m.mr?.mrId) === String(parsed.mrId) &&
        ACTIVE_MR_STATUSES.has(m.status),
    );
    if (existingInChat) {
      if (mrSpec.lastInboundSender !== undefined) {
        existingInChat.mr.lastInboundSender = normalizeInboundSender(mrSpec.lastInboundSender);
        this._persistChat(chat);
      }
      return {
        chat: this._formatChatForApi(chat),
        member: this._formatMemberForApi(chat, existingInChat),
        existed: true,
      };
    }

    const repoName =
      parsed.repoName ||
      detail.repoName ||
      detail.projectName ||
      detail.sourceRepoName ||
      String(mrSpec.repoName || `repo-${parsed.repoId}`);
    const sourceBranch = String(mrSpec.sourceBranch || detail.sourceBranch || detail.source_branch || "").trim();
    const targetBranch = String(mrSpec.targetBranch || detail.targetBranch || detail.target_branch || "master").trim();
    const title = String(mrSpec.title || detail.title || detail.name || `MR !${parsed.mrId}`).trim();
    const mrUrl = buildCanonicalReviewUrl(
      {
        repoPath:
          parsed.repoPath ||
          detail.targetRepo?.pathWithNamespace ||
          detail.sourceRepo?.pathWithNamespace ||
          "",
        repoName,
        repoId: parsed.repoId,
        mrId: parsed.mrId,
        fallbackUrl: parsed.rawUrl || detail.url || detail.webUrl || "",
      },
      this.pluginHost,
    );

    const recentDispatch = mrGateway?.getRecentDispatch?.(parsed.repoId, parsed.mrId) || null;
    const requestInitialReview =
      mrSpec.requestInitialReview !== undefined
        ? Boolean(mrSpec.requestInitialReview)
        : Boolean(mrGateway?.config?.autoRequestInitialReview);

    const explicitReviewer = mrSpec.preferredReviewer
      ? mrGateway?.resolveReviewerSpec?.(mrSpec.preferredReviewer) || null
      : null;
    const dispatcherReviewer = recentDispatch?.assignedReviewer || mrSpec.assignedReviewer || null;
    const reviewerOrder = mrGateway
      ? mrGateway.buildReviewerOrder(
          getReviewerId(explicitReviewer) || getReviewerId(dispatcherReviewer) || explicitReviewer?.name || "",
        )
      : [];
    const initialReviewer =
      explicitReviewer || dispatcherReviewer || (requestInitialReview ? reviewerOrder[0] || null : null);
    const initialReviewerId = getReviewerId(initialReviewer);
    const reviewerIndex = initialReviewerId
      ? Math.max(0, reviewerOrder.findIndex((r) => getReviewerId(r) === initialReviewerId))
      : 0;

    // Pair with existing dev member (or create one if requested / missing)
    let pairedDev = null;
    if (mrSpec.pairedDevMemberId) {
      pairedDev = chat.members.find((m) => m.id === mrSpec.pairedDevMemberId && m.role === "dev") || null;
    }
    if (!pairedDev) {
      pairedDev = this._selectPreferredDevForMr(chat, { parsed, repoName, sourceBranch });
    }
    if (!pairedDev && mrSpec.ensureDev !== false) {
      const resolvedRepoPath =
        mrSpec.worktreePath ||
        mrSpec.repoPath ||
        this.deps.worktreeManager?.resolveLocalRepoPath?.(repoName, "") ||
        chat.defaultCwd ||
        "";
      pairedDev = this._addAgyMemberSync(chat, {
        role: "dev",
        cwd: resolvedRepoPath,
        worktreePath: mrSpec.worktreePath || "",
        repoPath: mrSpec.repoPath || "",
        model: this._config.mrDevModel || "",
      });
    } else if (pairedDev && mrSpec.worktreePath && !pairedDev.worktreePath) {
      pairedDev.worktreePath = String(mrSpec.worktreePath);
    }

    const label = this._computeUniqueMemberLabel(chat, {
      role: "mr_review",
      desiredLabel: spec.label || "",
      mrId: parsed.mrId,
      repoName,
    });

    const initialMsgIds = [
      ...(Array.isArray(mrSpec.initialDispatchMsgIds) ? mrSpec.initialDispatchMsgIds : []),
      ...(Array.isArray(recentDispatch?.msgIds) ? recentDispatch.msgIds : []),
    ].map(String);

    const member = {
      id: this._nextId("mem"),
      role: "mr_review",
      mrReviewMode: "author_gateway",
      label,
      roleTag: "MR 评审",
      builtin: false,
      engine: "mr_gateway",
      pairedDevMemberId: pairedDev?.id || "",
      status: "reviewing",
      createdAt: Date.now(),
      mr: {
        repoId: String(parsed.repoId),
        mrId: String(parsed.mrId),
        repoName,
        title,
        mrUrl,
        sourceBranch,
        targetBranch,
        groupSessionId: String(mrSpec.groupSessionId || mrGateway?.config?.defaultGroupSessionId || ""),
        autoMerge: mrSpec.autoMerge !== undefined ? Boolean(mrSpec.autoMerge) : mrGateway?.config?.defaultAutoMerge ?? true,
        requestInitialReview,
        note: String(mrSpec.note || "").trim(),
        inputWorktreePath: String(mrSpec.worktreePath || "").trim(),
        inputRepoPath: String(mrSpec.repoPath || "").trim(),
        reviewers: reviewerOrder,
        reviewerIndex,
        currentReviewer: initialReviewer,
        lastInboundSender: normalizeInboundSender(mrSpec.lastInboundSender),
        triedReviewerIds: initialReviewerId ? [initialReviewerId] : [],
        round: 0,
        sameRootCauseStreak: 0,
        lastRootCauseTag: "",
        deepAuditMode: false,
        sentGroupMsgIds: [...new Set(initialMsgIds)].slice(-100),
        checkpointsSummary: null,
        lastError: "",
        allPassNotifiedAt: 0,
        lastNotifiedPendingAiSig: "",
      },
    };
    chat.members.push(member);

    if (!silent) {
      const reviewerDesc = initialReviewer
        ? `评审人 @${initialReviewer.name}`
        : "等待调度器自动分配评审人";
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text:
          `${invitedBy} 拉入「${member.label}」绑定 ${repoName} !${parsed.mrId}（${title}）\n` +
          `分支：${sourceBranch || "?"} → ${targetBranch} | 自动合并：${member.mr.autoMerge ? "开启" : "关闭"} | ${reviewerDesc}` +
          (pairedDev ? ` | 对应研发：@${pairedDev.label}` : ""),
        meta: { mrUrl, repoId: parsed.repoId, mrId: parsed.mrId },
      });
    } else {
      this._emitChatUpdated(chat);
    }

    if (mrSpec.initialDispatchText) {
      this._appendTimeline(chat, {
        kind: "member",
        sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
        subtitle: "自动分派",
        text: String(mrSpec.initialDispatchText),
        meta: { mrId: member.mr.mrId, assignedReviewer: initialReviewer?.name || "" },
      });
    }

    // Async bootstrap: optional initial review request + live checkpoint & AI comment check
    void this._bootstrapMrMember(chat.id, member.id, {
      skipInitialHygiene: Boolean(mrSpec.skipInitialHygiene),
    }).catch((err) => {
      this.logger.warn?.(`[collab] MR bootstrap error (${chat.id}/${member.id}): ${err.message}`);
    });

    return { chat: this._formatChatForApi(chat), member: this._formatMemberForApi(chat, member), existed: false };
  }

  async _invitePeerMrReviewer(
    chat,
    mrSpec = {},
    { parsed = {}, detail = {}, reviewAuthor = "", silent = false, invitedBy = "我", onEnqueueTurn = null } = {},
  ) {
    const mrGateway = this.deps.mrGateway;
    let resolvedDetail = detail && typeof detail === "object" ? detail : {};
    if (parsed.repoId && parsed.mrId && Object.keys(resolvedDetail).length === 0 && mrGateway) {
      try {
        resolvedDetail = await mrGateway.fetchMrDetail(parsed.repoId, parsed.mrId);
      } catch (err) {
        this.logger.warn?.(`[collab] peer MR fetchMrDetail failed for !${parsed.mrId}: ${err.message}`);
      }
    }

    // Deduplicate same peer MR reviewer already in this chat
    if (parsed.repoId && parsed.mrId) {
      const existingPeer = chat.members.find(
        (m) =>
          m.role === "mr_review" &&
          m.engine === "agy" &&
          String(m.peerMr?.repoId) === String(parsed.repoId) &&
          String(m.peerMr?.mrId) === String(parsed.mrId),
      );
      if (existingPeer) {
        const wtBind = bindPeerWorktreeToMember(chat, existingPeer, { repoId: parsed.repoId, mrId: parsed.mrId, repoName: existingPeer.peerMr?.repoName || parsed.repoName || mrSpec.repoName || "", sourceBranch: existingPeer.peerMr?.sourceBranch || mrSpec.sourceBranch || "", explicitWorktreePath: mrSpec.worktreePath || "", explicitCwd: mrSpec.cwd || "", explicitRepoPath: mrSpec.repoPath || "" }, this.deps.worktreeManager);
        if (wtBind.cwdChanged) this._recycleIdleMemberSession(chat, existingPeer);
        if (wtBind.bound) this._emitChatUpdated(chat);
        let enqueued = false;
        if (mrSpec.initialMessage && String(mrSpec.initialMessage).trim()) {
          const enqueueOpts = {
            triggerPrompt: String(mrSpec.initialMessage).trim(),
            fromLabel: invitedBy,
            isAutoHandoff: invitedBy !== "我",
          };
          if (typeof onEnqueueTurn === "function") {
            enqueued = onEnqueueTurn(existingPeer, enqueueOpts) !== false;
          } else {
            void this._enqueueMemberTurn(chat.id, existingPeer.id, enqueueOpts).catch((err) => {
              this.logger.error?.(`[collab] initialMessage for existing peer ${existingPeer.label} failed: ${err.message}`);
            });
            enqueued = true;
          }
        }
        return {
          chat: this._formatChatForApi(chat),
          member: this._formatMemberForApi(chat, existingPeer),
          existed: true,
          enqueued,
        };
      }
    }

    const repoName =
      parsed.repoName ||
      resolvedDetail.repoName ||
      resolvedDetail.projectName ||
      resolvedDetail.sourceRepoName ||
      String(mrSpec.repoName || (parsed.repoId ? `repo-${parsed.repoId}` : "")).trim();
    const sourceBranch = String(
      mrSpec.sourceBranch || resolvedDetail.sourceBranch || resolvedDetail.source_branch || "",
    ).trim();
    const targetBranch = String(
      mrSpec.targetBranch || resolvedDetail.targetBranch || resolvedDetail.target_branch || "",
    ).trim();
    const title = String(
      mrSpec.title || resolvedDetail.title || resolvedDetail.name || (parsed.mrId ? `MR !${parsed.mrId}` : ""),
    ).trim();
    const author = reviewAuthor || formatReviewAuthor(resolvedDetail) || String(mrSpec.author || "").trim();
    const mrUrl =
      parsed.repoId && parsed.mrId
        ? buildCanonicalReviewUrl(
            {
              repoPath:
                parsed.repoPath ||
                resolvedDetail.targetRepo?.pathWithNamespace ||
                resolvedDetail.sourceRepo?.pathWithNamespace ||
                "",
              repoName,
              repoId: parsed.repoId,
              mrId: parsed.mrId,
              fallbackUrl: parsed.rawUrl || mrSpec.mrUrl || mrSpec.url || resolvedDetail.url || resolvedDetail.webUrl || "",
            },
            this.pluginHost,
          )
        : String(mrSpec.mrUrl || mrSpec.url || parsed.rawUrl || "").trim();

    const resolvedCwd =
      String(mrSpec.cwd || "").trim() ||
      (repoName ? this.deps.worktreeManager?.resolveLocalRepoPath?.(repoName, "") || "" : "") ||
      String(chat.defaultCwd || "").trim();

    const label = this._computeUniqueMemberLabel(chat, {
      role: "mr_review",
      desiredLabel: mrSpec.label || mrSpec.name || "",
      mrId: parsed.mrId || "",
      repoName,
      cwd: resolvedCwd,
    });

    const peerMr =
      mrUrl || parsed.mrId || repoName
        ? {
            repoId: String(parsed.repoId || "").trim(),
            mrId: String(parsed.mrId || "").trim(),
            repoName,
            title,
            mrUrl,
            sourceBranch,
            targetBranch,
            author,
            requesterId: String(mrSpec.requesterId || chat.linkedSession?.lastSenderId || "").trim(),
            requesterName: String(mrSpec.requesterName || chat.linkedSession?.lastSenderName || "").trim(),
            requesterType: String(mrSpec.requesterType || chat.linkedSession?.lastSenderType || "").trim(),
            requesterMsgId: String(mrSpec.requesterMsgId || chat.linkedSession?.lastMsgId || "").trim(),
            replySessionId: String(mrSpec.replySessionId || chat.linkedSession?.sessionId || "").trim(),
            allowApprove: mrSpec.allowApprove !== undefined ? Boolean(mrSpec.allowApprove) : true,
            note: String(mrSpec.note || "").trim(),
          }
        : null;

    const lastMsg = chat.timeline[chat.timeline.length - 1];
    const member = {
      id: this._nextId("mem"),
      role: "mr_review",
      mrReviewMode: "peer_review",
      label,
      roleTag: "MR 评审 · 他人MR",
      builtin: false,
      engine: "agy",
      provider: normalizeProviderId(mrSpec.provider),
      permissionMode: normalizePermissionMode(mrSpec.permissionMode || "readonly", "readonly"),
      model: String(mrSpec.model || this._config.mrDevModel || "").trim(),
      effort: normalizeEffort(mrSpec.effort),
      mode: normalizeMode(mrSpec.mode),
      cwd: resolvedCwd,
      worktreePath: "",
      repoPath: "",
      ownedWorktree: false,
      systemPrompt: String(mrSpec.systemPrompt || "").trim(),
      conversationId: "",
      lastSeenMsgId: lastMsg?.id || "",
      lastUsage: null,
      cumulativeUsage: null,
      compactedSummary: "",
      injectedCapabilityPacks: [],
      injectedMemoryIds: [],
      status: "idle",
      createdAt: Date.now(),
      ...(peerMr ? { peerMr } : {}),
    };
    bindPeerWorktreeToMember(chat, member, { repoId: parsed.repoId, mrId: parsed.mrId, repoName, sourceBranch, explicitWorktreePath: mrSpec.worktreePath || "", explicitCwd: mrSpec.cwd || "", explicitRepoPath: mrSpec.repoPath || "" }, this.deps.worktreeManager);
    chat.members.push(member);
    chat.updatedAt = Date.now();

    if (mrUrl && this.deps.resourceManager?.registerExplicitResource) {
      try {
        this.deps.resourceManager.registerExplicitResource(
          chat,
          {
            kind: "browser",
            title: title ? `MR !${parsed.mrId || ""} · ${title}`.trim() : `Code Review ${repoName} !${parsed.mrId || ""}`.trim(),
            url: mrUrl,
            summary: author ? `他人 PR/MR 评审（作者：${author}）` : "他人 PR/MR 评审页面",
          },
          {
            source: "agent",
            memberId: member.id,
            memberLabel: member.label,
            fallbackCwd: member.cwd || resolvedCwd || this.getEffectiveCwd(chat, member),
          },
        );
      } catch {
        // Non-fatal resource registration
      }
    }

    if (!silent) {
      const targetDesc = peerMr?.mrId
        ? `，目标 ${peerMr.repoName || ""} !${peerMr.mrId}${peerMr.author ? `（作者：${peerMr.author}）` : ""}`
        : peerMr?.mrUrl
          ? `，目标 ${peerMr.mrUrl}`
          : "";
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: `${invitedBy} 拉入「${member.label}」（他人 MR 评审员）加入协作群${targetDesc}`,
        ...(peerMr?.mrUrl ? { meta: { mrUrl: peerMr.mrUrl, repoId: peerMr.repoId, mrId: peerMr.mrId } } : {}),
      });
    } else {
      this._emitChatUpdated(chat);
    }

    const initialPrompt =
      String(mrSpec.initialMessage || "").trim() ||
      (mrSpec.autoStart !== false && (peerMr?.mrUrl || peerMr?.mrId)
        ? `请按代码评审协议独立只读核查 ${peerMr.repoName || ""} ${peerMr.mrId ? `!${peerMr.mrId}` : peerMr.mrUrl}${peerMr.author ? `（作者：${peerMr.author}）` : ""}：先完成前置快检、全量评论分页与 git merge-tree 基线冻结，按三档定级核查真实 diff 与检查项，必要时在对应分支隔离 Worktree 启动隔离服务进行真实 E2E 验证并如实披露已验证项与未验证缺口${peerMr.note ? `（背景说明：${peerMr.note}）` : ""}；完成后输出结构化评审结论并按需同步外部会话。`
        : "");

    if (mrSpec.prepareWorktree && peerMr?.sourceBranch && !member.worktreePath) {
      await this.preparePeerMrWorktree(chat.id, {
        memberId: member.id,
        waitForDeps: mrSpec.waitForDeps !== false,
      }).catch((err) => {
        this.logger.warn?.(`[collab] eager peer MR worktree prep failed (${chat.id}/${member.id}): ${err.message}`);
      });
    }

    let enqueued = false;
    if (initialPrompt) {
      const enqueueOpts = {
        triggerPrompt: initialPrompt,
        fromLabel: invitedBy,
        isAutoHandoff: invitedBy !== "我",
      };
      if (typeof onEnqueueTurn === "function") {
        enqueued = onEnqueueTurn(member, enqueueOpts) !== false;
      } else {
        void this._enqueueMemberTurn(chat.id, member.id, enqueueOpts).catch((err) => {
          this.logger.error?.(`[collab] initialMessage for peer MR reviewer ${member.label} failed: ${err.message}`);
        });
        enqueued = true;
      }
    }

    return {
      chat: this._formatChatForApi(chat),
      member: this._formatMemberForApi(chat, member),
      existed: false,
      enqueued,
    };
  }

  async _bootstrapMrMember(chatId, memberId, { skipInitialHygiene = false } = {}) {
    const mrGateway = this.deps.mrGateway;
    if (!mrGateway) return;
    const chat = this._getRawChat(chatId);
    const member = chat?.members?.find((m) => m.id === memberId && m.role === "mr_review" && m.engine === "mr_gateway");
    if (!chat || !member || !member.mr) return;

    const mr = member.mr;

    // 1. Check current code-review checkpoints first
    const checkpoints = await mrGateway.fetchMrCheckpoints(mr.repoId, mr.mrId).catch(() => null);
    if (checkpoints) {
      mr.checkpointsSummary = checkpoints;
      this._emitChatUpdated(chat);
      if (checkpoints.allPass) {
        await this._forwardMrApproved(chat, member, {
          reason: "接入时已核准且全部卡点通过",
          checkpoints,
        });
        return;
      }
    }

    // 2. Check pending AI bot status=3 comments for hygiene triage
    const pendingAi = await mrGateway.fetchPendingAiComments(mr.repoId, mr.mrId).catch(() => []);
    if (pendingAi.length > 0) {
      const sig = pendingAi
        .map((c) => c.noteId)
        .sort()
        .join(",");
      mr.lastNotifiedPendingAiSig = sig;
      if (!skipInitialHygiene) {
        const preview = pendingAi
          .slice(0, 6)
          .map((c, i) => `${i + 1}. [noteId=${c.noteId}] ${c.filePath ? `(${c.filePath}) ` : ""}${c.body.replace(/\s+/g, " ").slice(0, 140)}`)
          .join("\n");
        await this._forwardMrFeedbackToDev(chat, member, {
          source: "initial_hygiene",
          reviewerName: "CR 助手",
          feedbackText: `检测到 ${pendingAi.length} 条待确认 (status=3) 的 CR 助手评论，请先做卫生分诊（纯风格直接 MARK_IGNORED，真实逻辑缺陷修复后 MARK_RESOLVED）：\n${preview}`,
          skipRoundIncrement: true,
        });
      }
    }

    // 3. Only send initial review ping if explicitly requested
    if (mr.requestInitialReview && mr.currentReviewer && ACTIVE_MR_STATUSES.has(member.status)) {
      await this.mrControl(chat.id, member.id, {
        action: "send_group",
        text: `${mr.mrUrl} review 并核准`,
        mentionReviewer: true,
      });
    }
  }

  updateMember(chatId, memberId, patch = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) throw new Error(`协作对话不存在: ${chatId}`);
    const member = chat.members.find((m) => m.id === memberId);
    if (!member) throw new Error(`成员不存在: ${memberId}`);

    const prevModel = member.model || "";
    const prevEffort = member.effort || "";
    const prevMode = member.mode || "auto";
    const prevCwd = member.cwd || "";
    const prevProvider = normalizeProviderId(member.provider);
    const prevPermMode = member.permissionMode || "";

    if (typeof patch.label === "string" && patch.label.trim() && !member.builtin) {
      const sanitized = sanitizeMemberLabel(patch.label, { preserveBang: member.role === "mr_review" });
      if (sanitized) member.label = sanitized;
    }
    if ("specialty" in patch) {
      member.specialty = normalizeSpecialty(patch.specialty);
    }
    if ("ownedPaths" in patch) {
      member.ownedPaths = normalizeOwnedPaths(patch.ownedPaths);
    }
    if ("currentTask" in patch || "taskSummary" in patch) {
      member.currentTask = normalizeCurrentTask("currentTask" in patch ? patch.currentTask : patch.taskSummary);
    }
    if ("isolateWorktree" in patch) {
      member.isolateWorktree = Boolean(patch.isolateWorktree);
    }
    if (member.engine === "agy") {
      if ("provider" in patch) {
        member.provider = normalizeProviderId(patch.provider);
      }
      if ("permissionMode" in patch) {
        const rawPm = String(patch.permissionMode || "").trim().toLowerCase();
        if (!rawPm) delete member.permissionMode;
        else if (PERMISSION_MODES.includes(rawPm)) member.permissionMode = rawPm;
      }
      const nextProvider = normalizeProviderId(member.provider);
      const providerChanged = nextProvider !== prevProvider;

      if ("model" in patch) {
        const nextModel = String(patch.model || "").trim();
        if (nextModel) {
          member.model = nextModel;
        } else if (providerChanged) {
          member.model = this._resolveProviderDefaultModel(nextProvider);
        } else {
          member.model = "";
        }
      } else if (providerChanged) {
        member.model = this._resolveProviderDefaultModel(nextProvider);
      }

      if ("effort" in patch) {
        const eff = String(patch.effort || "").trim().toLowerCase();
        member.effort = VALID_EFFORTS.has(eff) ? eff : "";
      } else if (providerChanged) {
        member.effort = this._resolveProviderDefaultEffort(nextProvider);
      }

      if ("mode" in patch) {
        const md = String(patch.mode || "auto").trim().toLowerCase();
        member.mode = VALID_MODES.has(md) ? md : "auto";
      }
      if ("cwd" in patch) member.cwd = String(patch.cwd || "").trim();
      if ("systemPrompt" in patch) member.systemPrompt = String(patch.systemPrompt || "").trim();

      const changed =
        providerChanged ||
        (member.model || "") !== prevModel ||
        (member.effort || "") !== prevEffort ||
        (member.mode || "auto") !== prevMode ||
        (member.permissionMode || "") !== prevPermMode ||
        (member.cwd || "") !== prevCwd;
      const key = this._runtimeKey(chatId, memberId);
      if (providerChanged) {
        this._dropWarmSessionForMember(member);
        member.conversationId = "";
        this._resetMemberPromptState(key, member);
      }
      if (changed && !this._runtimes.get(key)?.inTurn) {
        const s = this._sessions.get(key);
        if (s) {
          this._sessions.delete(key);
          this._closeOrReleaseSession(s, { conversationId: member.conversationId, reusable: false, immediate: true });
        }
        this._dropWarmSessionForMember(member);
      }
    } else if (member.role === "mr_review" && member.engine === "mr_gateway" && member.mr) {
      if ("pairedDevMemberId" in patch) {
        member.pairedDevMemberId = String(patch.pairedDevMemberId || "").trim();
      }
      if ("autoMerge" in patch) {
        member.mr.autoMerge = Boolean(patch.autoMerge);
      }
      if ("note" in patch) {
        member.mr.note = String(patch.note || "").trim();
      }
    }

    chat.updatedAt = Date.now();
    this._emitChatUpdated(chat);
    return { chat: this._formatChatForApi(chat), member: this._formatMemberForApi(chat, member) };
  }

  updateRole(chatId, memberId, patch = {}) {
    return this.updateMember(chatId, memberId, patch);
  }

  async removeMember(chatId, memberId, { reason = "", silent = false } = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) throw new Error(`协作对话不存在: ${chatId}`);
    const idx = chat.members.findIndex((m) => m.id === memberId);
    if (idx < 0) return false;
    const member = chat.members[idx];
    if (member.builtin || member.role === "moderator") {
      throw new Error("不能移出群内内置的「主管理」");
    }

    const key = this._runtimeKey(chatId, memberId);
    const affectedBatchTasks = [];
    const rt = this._runtimes.get(key);
    const wasBusyBeforeClose = Boolean(rt?.busy || rt?.inTurn);
    if (rt?.activeBatchId && rt?.activeTaskId) {
      affectedBatchTasks.push({ batchId: rt.activeBatchId, taskId: rt.activeTaskId });
    }
    const q = this._queues.get(key);
    let droppedQueueCount = 0;
    if (Array.isArray(q) && q.length > 0) {
      const dropped = q.splice(0, q.length);
      droppedQueueCount = dropped.length;
      for (const j of dropped) {
        if (j.batchId && j.batchTaskId) {
          affectedBatchTasks.push({ batchId: j.batchId, taskId: j.batchTaskId });
        }
        try {
          j.resolve?.({ aborted: true, removed: true });
        } catch {}
      }
    }
    this._queues.delete(key);
    this._syncCheckpointQueues(chat, memberId);
    this.deps.browserWatcher?.cancelWatchesForChat?.(chatId, { memberId, reason: "member_dismissed" });

    const s = this._sessions.get(key);
    const agySnap = this._agyCleaner.snapshotMemberForRemove(chat, member, s);
    if (rt) { rt.aborted = true; rt.busy = false; rt.inTurn = false; }
    this._drainTokens.delete(key);
    this._draining.delete(key);
    this._runtimes.delete(key);
    this._resetMemberPromptState(key, member);
    const pAbort = this._providerAborts.get(key);
    if (pAbort) { this._providerAborts.delete(key); try { pAbort.abort("成员已被移出"); } catch {} }
    chat.members.splice(idx, 1);
    this._clearCheckpointInFlight(chat, memberId, { clearQueue: true });
    if (s) { this._sessions.delete(key); await this._closeOrReleaseSessionAndWait(s, { conversationId: member.conversationId, reusable: false, immediate: true }); }
    const rm = this.deps.resourceManager;
    if (rm?.archiveResourcesForDirs && rm.archiveResourcesForDirs(chat, collectMemberRemovalDirs({ member, agySnap, brainDirs: rm.brainDirs, agyHomeDir: this._agyCleaner?.agyHomeDir }))?.changed) this._persistChat?.(chat, { urgent: true });
    this._agyCleaner.finalizeRemove(agySnap, chat, member);
    try { await this.deps.lockedUseManager?.releaseLeasesByOwner?.({ chatId, memberId, reason: "agent_dismissed" }); } catch {}

    if (member.ownedWorktree && member.worktreePath && this.deps.worktreeManager) {
      const removedWtPath = member.worktreePath;
      const removedRepoPath = member.repoPath || "";
      const cleaned = await this.deps.worktreeManager.cleanupWorktree({
        worktreePath: removedWtPath,
        repoPath: removedRepoPath,
        ownedWorktree: true,
        ownerKey: key,
      });
      if (cleaned || !isExistingDir(removedWtPath, { bypassCache: true })) {
        this._clearWorktreeReferences(chat, removedWtPath, {
          targetMembers: [member],
          fallbackRepoPath: removedRepoPath,
        });
      }
    }

    const cleanReason = String(reason || "").trim();
    if (!silent) {
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: `已将「${member.label}」移出协作群${cleanReason ? `（${cleanReason}）` : ""}`,
        meta: {
          eventType: "member_retired",
          memberId: member.id,
          memberLabel: member.label,
          role: member.role,
          reason: cleanReason,
        },
      });
    } else {
      chat.updatedAt = Date.now();
      this._emitChatUpdated(chat);
    }

    // Settle any active dispatch tasks associated with this removed member so barriers never hang
    for (const item of affectedBatchTasks) {
      this._settleBatchTask(chat, item.batchId, item.taskId, "aborted", cleanReason || "成员已移出");
    }
    this._settleRunningBatchTasksForMember(chat, memberId, "aborted", cleanReason || "成员已移出");
    if (member.role !== "moderator") {
      this._handleWorkerAbortOrRemoveForAutoReflow(chat, member, {
        reason: cleanReason || "成员已移出",
        statusWord: "已移出",
        hadActiveWork: Boolean(wasBusyBeforeClose || droppedQueueCount > 0 || affectedBatchTasks.length > 0),
      });
    }

    return true;
  }

  async cleanupIdleDynamicMembers(chatId) {
    const chat = this._requireChat(chatId);
    const dynamicCandidates = (chat.members || []).filter(
      (m) => m.dynamic && !m.builtin && m.role !== "moderator",
    );
    const removed = [];
    const skipped = [];

    for (const m of dynamicCandidates) {
      const key = this._runtimeKey(chat.id, m.id);
      const rt = this._runtimes.get(key);
      const qLen = (this._queues.get(key) || []).length;
      if (rt?.busy || rt?.inTurn) {
        skipped.push({ id: m.id, label: m.label, reason: "正在执行中" });
        continue;
      }
      if (m.status === "interrupted") {
        skipped.push({ id: m.id, label: m.label, reason: "存在待恢复的中断断点" });
        continue;
      }
      if (qLen > 0) {
        skipped.push({ id: m.id, label: m.label, reason: `尚有 ${qLen} 条排队任务` });
        continue;
      }
      const ok = await this.removeMember(chat.id, m.id, { reason: "清理空闲动态角色", silent: true });
      if (ok) {
        removed.push({ id: m.id, label: m.label, role: m.role });
      }
    }

    if (removed.length > 0) {
      const first = removed[0];
      const names = removed.map((r) => r.label).join("、");
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: `已清理 ${removed.length} 个空闲动态角色：${names}`,
        meta: {
          eventType: "member_retired",
          memberId: first.id,
          memberLabel: removed.length === 1 ? first.label : names,
          role: first.role,
          reason: "批量清理空闲动态角色",
          members: removed,
        },
      });
    }

    return {
      removed,
      skipped,
      chat: this._formatChatForApi(chat),
    };
  }

  async abortMemberTurn(chatId, memberId, reason = "已手动打断本轮执行", { clearQueue = false } = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    const member = chat.members.find((m) => m.id === memberId);
    if (!member) {
      const err = new Error(`成员不存在: ${memberId}`);
      err.statusCode = 404;
      throw err;
    }

    const key = this._runtimeKey(chatId, memberId);
    let clearedCount = 0;
    const droppedBatchTasks = [];
    if (clearQueue) {
      const q = this._queues.get(key);
      if (Array.isArray(q) && q.length > 0) {
        clearedCount = q.length;
        const dropped = q.splice(0, q.length);
        for (const j of dropped) {
          if (j.batchId && j.batchTaskId) {
            droppedBatchTasks.push({ batchId: j.batchId, taskId: j.batchTaskId });
          }
          try {
            j.resolve?.({ aborted: true, cleared: true });
          } catch {}
        }
      }
      this._queues.delete(key);
      this._syncCheckpointQueues(chat, memberId);
    }

    const prevRt = this._runtimes.get(key);
    this.deps.browserWatcher?.cancelWatchesForChat?.(chatId, { memberId, reason: "member_aborted" });
    const prevTurnSeq = prevRt?.turnSeq || 0;
    const prevActiveBatchId = prevRt?.activeBatchId || null;
    const prevActiveTaskId = prevRt?.activeTaskId || "";
    const wasBusy = Boolean(prevRt?.busy || prevRt?.inTurn);
    if (prevRt && wasBusy) {
      prevRt.aborted = true;
    }
    // Clear pending auto-reflow & wait barrier BEFORE abortTurn/pAbort so the moderator drain-loop finally block cannot flush after manual abort.
    if (member.role === "moderator") {
      this._pendingAutoReflows.delete(chat.id);
      this._autoReflowState.clearChat(chat.id);
    }
    const s = this._sessions.get(key);
    const pAbort = this._providerAborts.get(key);
    const hadSession = Boolean(s || pAbort);
    cancelMemberPendingApprovals(this.permissionGuard, chatId, memberId, reason);
    if (prevRt) prevRt.waitingForApproval = false;
    if (s) {
      this._sessions.delete(key);
      await s.abortTurn(reason);
      this._releasePooledSession(s, { conversationId: member.conversationId, reusable: false });
    }
    if (pAbort) {
      this._providerAborts.delete(key);
      try {
        pAbort.abort(reason);
      } catch {}
    }
    try { await this.deps.lockedUseManager?.releaseLeasesByOwner?.({ chatId, memberId, reason: "agent_aborted" }); } catch {}

    // Only reset runtime if _drainMemberQueue has not already started a newer turn
    const latestRt = this._runtimes.get(key);
    if (!latestRt || (latestRt.turnSeq || 0) === prevTurnSeq) {
      let abortedProgress = latestRt?.progress || prevRt?.progress || null;
      if (wasBusy && abortedProgress?.status !== "aborted") {
        abortedProgress = computeMemberProgress({
          role: member.role,
          engine: member.engine,
          memberStatus: member.status,
          busy: false,
          inTurn: false,
          lastActivity: String(prevRt?.lastActivity || ""),
          detail: reason || "已中止",
          workLog: Array.isArray(prevRt?.liveWorkLog) ? prevRt.liveWorkLog : [],
          planSteps: Array.isArray(prevRt?.planSteps) ? prevRt.planSteps : [],
          prevProgress: prevRt?.progress || null,
          terminalState: "aborted",
        });
      }
      const preservedRt = latestRt || prevRt || {};
      this._runtimes.set(key, {
        busy: false,
        inTurn: false,
        turnSeq: prevTurnSeq,
        startedAt: 0,
        lastActivity: preservedRt.compacting ? String(preservedRt.lastActivity || "") : "",
        liveWorkLog: [],
        depsWarming: false,
        activeBatchId: null,
        activeTaskId: "",
        lastProgressAt: 0,
        planSteps: Array.isArray(latestRt?.planSteps || prevRt?.planSteps)
          ? [...(latestRt?.planSteps || prevRt?.planSteps)]
          : [],
        progress: abortedProgress,
        verification: createVerificationState({
          status: "idle",
          attempts: Number(latestRt?.verification?.attempts || prevRt?.verification?.attempts || 0),
          maxAttempts: this._getVerifyMaxAttempts(),
          summary: wasBusy ? "已由人工中止，跳过自检" : "",
          checkedAt: wasBusy ? Date.now() : 0,
        }),
        compacting: Boolean(preservedRt.compacting),
        compactingMode: String(preservedRt.compactingMode || ""),
        compactingStartedAt: Number(preservedRt.compactingStartedAt || 0),
        lastAutoCompactAttemptAt: Number(preservedRt.lastAutoCompactAttemptAt || 0),
        lastAutoCompactCompletedAt: Number(preservedRt.lastAutoCompactCompletedAt || 0),
        lastAutoCompactTurnSeq: Number(preservedRt.lastAutoCompactTurnSeq || 0),
        resetEpoch: Number(preservedRt.resetEpoch || 0),
      });
      if (member.status === "running" || member.status === "interrupted") member.status = "idle";
      this._clearCheckpointInFlight(chat, memberId, { clearQueue });
    } else {
      this._syncCheckpointQueues(chat, memberId);
    }

    if (prevActiveBatchId && prevActiveTaskId) {
      this._settleBatchTask(chat, prevActiveBatchId, prevActiveTaskId, "aborted", reason);
    }
    for (const item of droppedBatchTasks) {
      this._settleBatchTask(chat, item.batchId, item.taskId, "aborted", reason);
    }
    if (member.role !== "moderator") {
      this._handleWorkerAbortOrRemoveForAutoReflow(chat, member, {
        reason,
        statusWord: "已中止",
        hadActiveWork: Boolean(wasBusy || clearedCount > 0 || prevActiveBatchId),
      });
    }

    if (clearedCount > 0 && !hadSession && !wasBusy) {
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: `已清空「${member.label}」的 ${clearedCount} 条排队消息`,
        level: "warn",
      });
    } else if (clearedCount > 0) {
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: `已打断「${member.label}」并清空 ${clearedCount} 条排队消息`,
        level: "warn",
      });
    }

    this._emitChatBusyMetaDelta(chat);
    this._emitChatUpdated(chat, { deltaCovered: true });
    return { aborted: hadSession || wasBusy, clearedCount, chat: this._formatChatForApi(chat) };
  }

  clearMemberQueue(chatId, memberId) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    const member = chat.members.find((m) => m.id === memberId);
    if (!member) {
      const err = new Error(`成员不存在: ${memberId}`);
      err.statusCode = 404;
      throw err;
    }

    const key = this._runtimeKey(chatId, memberId);
    const q = this._queues.get(key);
    let clearedCount = 0;
    const droppedBatchTasks = [];
    if (Array.isArray(q) && q.length > 0) {
      clearedCount = q.length;
      const dropped = q.splice(0, q.length);
      for (const j of dropped) {
        if (j.batchId && j.batchTaskId) {
          droppedBatchTasks.push({ batchId: j.batchId, taskId: j.batchTaskId });
        }
        try {
          j.resolve?.({ aborted: true, cleared: true });
        } catch {}
      }
    }
    this._queues.delete(key);
    this._syncCheckpointQueues(chat, memberId);

    for (const item of droppedBatchTasks) {
      this._settleBatchTask(chat, item.batchId, item.taskId, "aborted", "排队任务已取消");
    }

    if (clearedCount > 0) {
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: `已取消「${member.label}」的 ${clearedCount} 条排队消息（当前轮次继续执行）`,
        level: "info",
      });
      this._emitChatBusyMetaDelta(chat);
      this._emitChatUpdated(chat, { deltaCovered: true });
    } else {
      this._emitChatUpdated(chat);
    }
    return { clearedCount, chat: this._formatChatForApi(chat) };
  }

  _resolveQueuedJobTarget(chatId, memberId, options = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    const member = chat.members.find((m) => m.id === memberId);
    if (!member) {
      const err = new Error(`成员不存在: ${memberId}`);
      err.statusCode = 404;
      throw err;
    }

    const opts = options && typeof options === "object" ? options : {};
    const rawJobId = opts.jobId;
    const cleanJobId = typeof rawJobId === "string" ? rawJobId.trim() : "";
    const rawIndex = opts.index;
    const hasIndexInput =
      rawIndex !== undefined && rawIndex !== null && !(typeof rawIndex === "string" && rawIndex.trim() === "");
    let parsedIndex = NaN;
    if (hasIndexInput) {
      if (typeof rawIndex === "number") {
        parsedIndex = rawIndex;
      } else if (typeof rawIndex === "string" && /^\d+$/.test(rawIndex.trim())) {
        parsedIndex = Number(rawIndex.trim());
      }
    }
    const isValidIndexInput = hasIndexInput && Number.isInteger(parsedIndex) && parsedIndex >= 0;

    if (!cleanJobId && !hasIndexInput) {
      const err = new Error("缺少目标排队任务标识（请提供 jobId 或合法 index）");
      err.statusCode = 400;
      throw err;
    }
    if (!cleanJobId && !isValidIndexInput) {
      const err = new Error(`非法的排队任务索引 index: ${rawIndex}`);
      err.statusCode = 400;
      throw err;
    }

    const key = this._runtimeKey(chatId, memberId);
    const queue = this._queues.get(key);
    if (!Array.isArray(queue) || queue.length === 0) {
      const err = new Error(`成员「${member.label}」当前没有排队中的任务`);
      err.statusCode = 404;
      throw err;
    }

    const targetIdx = cleanJobId
      ? queue.findIndex((item) => item && item.id === cleanJobId)
      : isValidIndexInput && parsedIndex < queue.length
        ? parsedIndex
        : -1;
    if (targetIdx < 0) {
      const detail = cleanJobId
        ? `未找到指定排队任务: ${cleanJobId}`
        : `排队任务索引越界: ${parsedIndex}（当前排队 ${queue.length} 条）`;
      const err = new Error(detail);
      err.statusCode = 404;
      throw err;
    }

    return { chat, member, key, queue, targetIdx };
  }

  removeQueuedJob(chatId, memberId, { jobId, index } = {}) {
    const { chat, member, key, queue, targetIdx } = this._resolveQueuedJobTarget(chatId, memberId, {
      jobId,
      index,
    });
    const [removedRaw] = queue.splice(targetIdx, 1);
    const removedJob = this._formatQueuedJobForApi(removedRaw, targetIdx);
    const isDeferredOwner = Boolean(removedRaw.deferredOwnerState);
    const removedPayload = getRemovedQueuedJobEditPayload(removedRaw);
    if (queue.length === 0) {
      this._queues.delete(key);
    }
    try {
      removedRaw.resolve?.({ aborted: true, cleared: true });
    } catch {}
    this._syncCheckpointQueues(chat, memberId);

    if (removedRaw.batchId && removedRaw.batchTaskId) {
      this._settleBatchTask(chat, removedRaw.batchId, removedRaw.batchTaskId, "aborted", "排队任务已取消");
    }

    if (!isDeferredOwner) {
      const preview = removedJob.snippet.length > 48 ? `${removedJob.snippet.slice(0, 48)}…` : removedJob.snippet;
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: preview
          ? `已移出「${member.label}」的排队消息：「${preview}」`
          : `已移出「${member.label}」的 1 条排队消息`,
        level: "info",
      });
    }
    this._emitChatBusyMetaDelta(chat);
    this._emitChatUpdated(chat, { deltaCovered: true });

    const pendingCount = (this._queues.get(key) || []).length;
    return {
      removed: true,
      removedJob,
      removedText: removedPayload.text,
      removedAttachments: removedPayload.attachments,
      removedComposerContexts: removedPayload.composerContexts,
      pendingCount,
      chat: this._formatChatForApi(chat),
    };
  }

  promoteQueuedJob(chatId, memberId, { jobId, index } = {}) {
    const { chat, key, queue, targetIdx } = this._resolveQueuedJobTarget(chatId, memberId, {
      jobId,
      index,
    });
    if (targetIdx > 0) {
      const [targetJob] = queue.splice(targetIdx, 1);
      queue.unshift(targetJob);
    }
    this._syncCheckpointQueues(chat, memberId);
    this._emitChatBusyMetaDelta(chat);
    this._emitChatUpdated(chat, { deltaCovered: true });
    const pendingCount = (this._queues.get(key) || []).length;
    return {
      promoted: true,
      pendingCount,
      chat: this._formatChatForApi(chat),
    };
  }

  async runQueuedJobNow(chatId, memberId, { jobId, index } = {}) {
    const { chat, key, queue, targetIdx } = this._resolveQueuedJobTarget(chatId, memberId, {
      jobId,
      index,
    });
    if (targetIdx > 0) {
      const [targetJob] = queue.splice(targetIdx, 1);
      queue.unshift(targetJob);
    }
    this._syncCheckpointQueues(chat, memberId);

    if (needsImmediateZombieSweep(this._runtimes.get(key), this._draining.has(key))) {
      this.sweepZombieBusyMembers({ zombieGraceMs: 0, skipDrainKeys: new Set([key]) });
    }
    const rt = this._runtimes.get(key);
    const isRunning = Boolean(rt?.busy || rt?.inTurn || this._sessions.has(key));
    if (isRunning) {
      await this.abortMemberTurn(chatId, memberId, "人工插队：立即执行指定排队消息", { clearQueue: false });
      if (!this._draining.has(key) && (this._queues.get(key) || []).length > 0) {
        void this._drainMemberQueue(chatId, memberId);
      }
    } else {
      if ((this._queues.get(key) || []).length > 0) {
        void this._drainMemberQueue(chatId, memberId);
      }
      this._syncCheckpointQueues(chat, memberId);
      this._emitChatBusyMetaDelta(chat);
      this._emitChatUpdated(chat, { deltaCovered: true });
    }

    const latestChat = this._getRawChat(chatId) || chat;
    const pendingCount = (this._queues.get(key) || []).length;
    return {
      started: true,
      pendingCount,
      chat: this._formatChatForApi(latestChat),
    };
  }

  async resetMemberContext(chatId, memberId) {
    const chat = this._getRawChat(chatId);
    if (!chat) throw new Error(`协作对话不存在: ${chatId}`);
    const member = chat.members.find((m) => m.id === memberId);
    if (!member || member.engine !== "agy") throw new Error("仅支持重置 AI 角色成员上下文");

    const key = this._runtimeKey(chatId, memberId);
    // Bump resetEpoch & release any in-flight compact lock BEFORE aborting so an in-flight compact
    // waking from abortTurn immediately sees the new epoch and never writes stale compactedSummary / timeline.
    const rtBeforeReset = this._getRuntime(chatId, memberId);
    const nextResetEpoch = (Number(rtBeforeReset.resetEpoch) || 0) + 1;
    rtBeforeReset.resetEpoch = nextResetEpoch;
    rtBeforeReset.compacting = false;
    rtBeforeReset.compactingMode = "";
    rtBeforeReset.compactingStartedAt = 0;
    this._activeCompacts.delete(key);

    await this.abortMemberTurn(chatId, memberId, "重置角色上下文", { clearQueue: true });
    this._dropWarmSessionForMember(member);
    this._resetMemberPromptState(key, member);
    const rtAfterReset = this._getRuntime(chatId, memberId);
    rtAfterReset.planSteps = [];
    rtAfterReset.progress = null;
    rtAfterReset.verification = null;
    rtAfterReset.lastProgressAt = 0;
    rtAfterReset.liveUsage = null;
    rtAfterReset.compacting = false;
    rtAfterReset.compactingMode = "";
    rtAfterReset.compactingStartedAt = 0;
    rtAfterReset.lastAutoCompactAttemptAt = 0;
    rtAfterReset.lastAutoCompactCompletedAt = 0;
    rtAfterReset.lastAutoCompactTurnSeq = 0;
    rtAfterReset.resetEpoch = Math.max(Number(rtAfterReset.resetEpoch || 0), nextResetEpoch);
    member.conversationId = "";
    member.lastUsage = null;
    member.cumulativeUsage = null;
    member.compactedSummary = "";
    member.injectedCapabilityPacks = [];
    member.injectedMemoryIds = [];
    this._settleRunningBatchTasksForMember(chat, memberId, "aborted", "重置角色上下文");
    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
      text: `已重置「${member.label}」的 Antigravity 会话上下文（保留群聊记录）`,
      meta: {
        eventType: "member_context_reset",
        memberId: member.id,
        memberLabel: member.label,
      },
    });
    return this._formatChatForApi(chat);
  }

  // MARK: - Group Routing & Owner Messaging

  _resolveMemberRef(chat, rawTarget, { preferIdle = false } = {}) {
    const ref = String(rawTarget || "")
      .trim()
      .replace(/^@+/, "");
    if (!ref) return null;
    const lowerRef = ref.toLowerCase();
    const exactId = chat.members.find((m) => m.id === ref);
    if (exactId) return exactId;
    const exactLabel = chat.members.find((m) => String(m.label || "").toLowerCase() === lowerRef);
    if (exactLabel) return exactLabel;
    const exactSpecialty = chat.members.find(
      (m) => m.specialty && normalizeSpecialty(m.specialty).toLowerCase() === lowerRef,
    );
    if (exactSpecialty) return exactSpecialty;
    // Match by role keyword (e.g. "dev", "研发", "mr_review", "MR评审", "qa", "测试", "moderator", "主管理")
    const roleAlias = {
      主管理: "moderator",
      管理: "moderator",
      moderator: "moderator",
      研发: "dev",
      开发: "dev",
      dev: "dev",
      测试: "qa",
      qa: "qa",
      mr评审: "mr_review",
      "mr 评审": "mr_review",
      mr_review: "mr_review",
      mr: "mr_review",
    }[lowerRef];
    if (roleAlias) {
      const roleMembers = chat.members.filter((m) => m.role === roleAlias);
      if (roleMembers.length > 0) {
        if (preferIdle) {
          const idleOne = roleMembers.find((m) => this._isMemberIdle(chat.id, m.id));
          if (idleOne) return idleOne;
        }
        return roleMembers[0];
      }
    }
    const mrNum = ref.match(/!?(\d+)$/)?.[1];
    if (mrNum) {
      const byMr = chat.members.find(
        (m) => m.role === "mr_review" && (String(m.mr?.mrId) === mrNum || String(m.peerMr?.mrId) === mrNum),
      );
      if (byMr) return byMr;
    }
    return (
      chat.members.find(
        (m) =>
          String(m.label || "").toLowerCase().includes(lowerRef) ||
          (m.specialty && normalizeSpecialty(m.specialty).toLowerCase().includes(lowerRef)),
      ) || null
    );
  }

  _enrichReplyTo(chat, rawReplyTo) {
    const norm = normalizeReplyTo(rawReplyTo);
    if (!norm) return null;
    if (norm.id) {
      const orig = (chat.timeline || []).find((e) => e.id === norm.id);
      if (orig) {
        if (!norm.senderMemberId && orig.sender?.memberId) norm.senderMemberId = orig.sender.memberId;
        if (!norm.senderRole && orig.sender?.role) norm.senderRole = orig.sender.role;
        if (!norm.author || norm.author === "消息") norm.author = orig.sender?.label || "消息";
        if (!norm.snippet) norm.snippet = String(orig.text || "").replace(/\s+/g, " ").trim().slice(0, 160);
      }
    }
    return norm;
  }

  _resolveOwnerRouting(chat, text, explicitMentions = [], replyTo = null) {
    return resolveOwnerRouting(chat, text, explicitMentions, replyTo, {
      resolveMemberRef: (c, ref) => this._resolveMemberRef(c, ref),
    });
  }

  _stripMentions(text, mentions = []) {
    return stripMentionsFromOwnerText(text, mentions);
  }

  async sendUserMessage(chatId, text, opts = {}) {
    return this.sendOwnerMessage(chatId, text, opts);
  }

  async queueUserMessage(chatId, text, opts = {}) {
    return this.sendOwnerMessage(chatId, text, { ...opts, delivery: "queue", interrupt: false });
  }

  async steerUserMessage(chatId, text, opts = {}) {
    return this.sendOwnerMessage(chatId, text, { ...opts, delivery: "steer", interrupt: true });
  }

  async sendOwnerMessage(
    chatId,
    text,
    {
      interrupt = false,
      clearQueue = false,
      mentions = [],
      replyTo = null,
      attachments = [],
      chatRefs = [],
      mode = "",
      composerContexts = [],
      requestId = "",
      delivery = "queue",
    } = {},
  ) {
    const chat = this._getRawChat(chatId);
    if (!chat) throw new Error(`协作对话不存在: ${chatId}`);

    const cleanAttachments = this._mergeAndEnrichAttachments(attachments, chatRefs);
    const cleanComposerContexts = Array.isArray(composerContexts)
      ? composerContexts.filter((c) => c && typeof c === "object")
      : [];
    const composerContextSummaries = this._summarizeComposerContexts(cleanComposerContexts);
    const deliveryMode = String(delivery || "queue").trim().toLowerCase() === "steer" ? "steer" : "queue";
    const effectiveInterrupt = Boolean(interrupt) || deliveryMode === "steer";
    const cleanRequestId = typeof requestId === "string" ? requestId.trim() : "";

    const cleanRaw = String(text ?? "").trim();
    if (!cleanRaw && cleanAttachments.length === 0 && cleanComposerContexts.length === 0) {
      throw new Error("消息内容或附件不能同时为空");
    }
    const hasElement = cleanAttachments.some((a) => a.kind === "element");
    const hasChatRef = cleanAttachments.some((a) => a.kind === "chat_ref");
    const clean =
      cleanRaw ||
      (cleanComposerContexts.length > 0 && cleanAttachments.length === 0
        ? "请结合所选 Skill、规则与附带的上下文完成当前任务。"
        : hasElement && hasChatRef
          ? "请结合附带的引用对话上下文与页面元素引用进行排查、分析与推进。"
          : hasElement
            ? "请查看附带的页面元素引用及备注并进行排查或修改。"
            : hasChatRef
              ? "请结合附带的引用对话上下文进行分析与推进。"
              : `请查看附带的 ${cleanAttachments.length} 个附件并分析。`);

    const normalizedReplyTo = this._enrichReplyTo(chat, replyTo);
    const { mentions: resolvedMentions, targets } = this._resolveOwnerRouting(
      chat,
      clean,
      mentions,
      normalizedReplyTo,
    );

    // Idempotent delivery journal gate before mutating timeline or enqueueing turns
    let journalReceipt = null;
    if (cleanRequestId && this.deliveryJournal && typeof this.deliveryJournal.beginAttempt === "function") {
      const attempt = this.deliveryJournal.beginAttempt({
        requestId: cleanRequestId,
        chatId: chat.id,
        targetMemberId: targets.map((t) => t.id).join(","),
        delivery: deliveryMode,
        payload: {
          text: cleanRaw,
          mentions: resolvedMentions.map((m) => m.memberId || m.label),
          mode: String(mode || ""),
          attachments: cleanAttachments.map((a) => a.id || a.name || a.kind),
          composerContexts: composerContextSummaries,
        },
        sender: { role: "owner", label: "我" },
      });
      if (attempt?.duplicate) {
        return {
          ok: true,
          duplicate: true,
          requestId: cleanRequestId,
          receipt: attempt.receipt,
          routedTargets: targets.map((t) => ({ memberId: t.id, role: t.role, label: t.label })),
          chat: this._formatChatForApi(chat),
        };
      }
      journalReceipt = attempt?.receipt || null;
    }

    this._emitHookEvent("session.message.sending", {
      chatId: chat.id,
      projectId: chat.projectId || "",
      requestId: cleanRequestId,
      delivery: deliveryMode,
      targetMemberIds: targets.map((t) => t.id),
    });

    // Owner input always resets unread counter
    chat.unreadCount = 0;

    // Direct owner message routed to a member supersedes any pending askUserQuestion from that member.
    const routedMemberIds = new Set(targets.map((t) => t.id));
    if (Array.isArray(chat.pendingQuestions) && chat.pendingQuestions.length > 0 && routedMemberIds.size > 0) {
      const kept = [];
      for (const pq of chat.pendingQuestions) {
        if (pq && pq.status === "pending" && pq.memberId && routedMemberIds.has(pq.memberId)) {
          this._archiveQuestionRecord(chat, pq, "superseded", {
            supersededBy: "owner_message",
            supersededAt: Date.now(),
          });
        } else if (pq && pq.status === "pending") {
          kept.push(pq);
        }
      }
      chat.pendingQuestions = kept;
    }

    const wedgedKeys = targets.filter((t) => t?.engine === "agy").map((t) => this._runtimeKey(chat.id, t.id)).filter((k) => needsImmediateZombieSweep(this._runtimes.get(k), this._draining.has(k)));
    if (wedgedKeys.length > 0) this.sweepZombieBusyMembers({ zombieGraceMs: 0, skipDrainKeys: new Set(wedgedKeys) });
    const targetCtx = {
      chatId: chat.id,
      runtimes: this._runtimes,
      draining: this._draining,
      queues: this._queues,
      runtimeKey: (cid, mid) => this._runtimeKey(cid, mid),
    };
    const anyTargetBusyOrQueued = hasAnyBusyOrQueuedTarget(targets, targetCtx);
    const allTargetsBusyOrQueued = areAllTargetsBusyOrQueued(targets, targetCtx);
    const effectiveOwnerDelivery = anyTargetBusyOrQueued && deliveryMode === "steer" ? "steer" : "queue";
    const ownerEntryDraft = {
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我", roleTag: "" },
      text: cleanRaw,
      ...(cleanAttachments.length ? { attachments: cleanAttachments } : {}),
      ...(composerContextSummaries.length ? { composerContexts: composerContextSummaries } : {}),
      ...(effectiveOwnerDelivery === "steer" ? { delivery: "steer" } : {}),
      ...(mode && VALID_MODES.has(mode) && mode !== "auto" ? { mode } : {}),
      ...(resolvedMentions.length ? { mentions: resolvedMentions } : {}),
      ...(normalizedReplyTo ? { replyTo: normalizedReplyTo } : {}),
    };
    const deferredOwnerState = allTargetsBusyOrQueued
      ? createDeferredOwnerState({
          commitKey: cleanRequestId || this._nextId("defer"),
          entryDraft: ownerEntryDraft,
          rawComposerContexts: cleanComposerContexts,
        })
      : null;
    const ownerEntry = allTargetsBusyOrQueued ? null : this._appendTimeline(chat, ownerEntryDraft);

    const snippetBase =
      cleanRaw ||
      cleanAttachments
        .map((a) =>
          a.kind === "element"
            ? `[页面元素:${a.selector || a.name}]`
            : a.kind === "chat_ref"
              ? `[引用对话:${a.title || a.name || a.chatId}]`
              : `[附件:${a.name}]`,
        )
        .join(" ") ||
      composerContextSummaries.map((c) => `[${c.kind}:${c.label || c.name}]`).join(" ");
    const answerReplyTo = {
      id: ownerEntry ? ownerEntry.id : "",
      author: "我",
      senderMemberId: "owner",
      senderRole: "owner",
      snippet: snippetBase.replace(/\s+/g, " ").slice(0, 140),
    };

    const stripped = this._stripMentions(clean, resolvedMentions) || clean;
    const attachmentBlock = formatAttachmentsForPrompt(cleanAttachments);
    const chatRefBlock = formatChatRefsForPrompt(
      cleanAttachments.filter((a) => a.kind === "chat_ref"),
      {
        getChat: (id) => this._getRawChat(id),
        getChatFilePath: (id) => this.getChatFilePath(id),
      },
    );
    const extraBlocks = [attachmentBlock, chatRefBlock].filter(Boolean).join("\n\n");
    const quotePrefix = normalizedReplyTo ? `[引用 ${normalizedReplyTo.author}：${normalizedReplyTo.snippet}]\n` : "";
    const compiledContext = cleanComposerContexts.length
      ? compileComposerContextBlock(stripped, cleanComposerContexts)
      : null;
    const effectiveUserText = compiledContext ? compiledContext.text : stripped;

    const promises = [];
    let enqueuedCount = 0;
    let lastDispatchError = null;
    for (const target of targets) {
      if (target.engine === "mr_gateway") {
        // Owner @MR评审 directly -> dispatch as outbound external review group message (or control intent)
        enqueuedCount += 1;
        promises.push(
          this._handleMessageToMrGateway(chat, target, {
            text: effectiveUserText,
            fromLabel: "我",
            replyTo: answerReplyTo,
          }),
        );
      } else {
        const effectiveMode =
          mode && VALID_MODES.has(String(mode).toLowerCase()) ? String(mode).toLowerCase() : target.mode || "auto";
        const planHeader =
          effectiveMode === "plan"
            ? "[执行模式：Plan 规划模式 — 请先调研分析并输出结构化方案与步骤，暂不要直接修改代码]\n"
            : "";
        const targetBusyOrQueued = isMemberBusyOrQueued(target, targetCtx);
        const targetDelivery = targetBusyOrQueued && deliveryMode === "steer" ? "steer" : "queue";
        const targetInterrupt = targetBusyOrQueued && (effectiveInterrupt || targetDelivery === "steer");
        const steerHeader =
          targetDelivery === "steer"
            ? "[优先纠偏消息（Steer）— 请优先按最新指令调整当前工作方向]\n"
            : "";
        const promptBody = `${steerHeader}${planHeader}${quotePrefix}${effectiveUserText}${extraBlocks ? `\n\n${extraBlocks}` : ""}`;
        try {
          const jobPromise = this._enqueueMemberTurn(chat.id, target.id, {
            triggerPrompt: promptBody,
            originalTriggerPrompt: stripped,
            fromLabel: "我",
            ownerEntryId: ownerEntry ? ownerEntry.id : "",
            replyToForAnswer: targets.length > 1 || Boolean(normalizedReplyTo) ? answerReplyTo : null,
            interrupt: targetInterrupt,
            clearQueue: Boolean(clearQueue),
            delivery: targetDelivery,
            deferredOwnerState,
            interruptReason:
              targetDelivery === "steer" ? "收到主人发出的优先纠偏消息（Steer）" : "收到主人发出的优先打断消息",
            isAutoHandoff: false,
            modeOverride: effectiveMode,
            attachments: cleanAttachments,
            mentionedMembers: targets,
          });
          enqueuedCount += 1;
          promises.push(jobPromise);
        } catch (enqueueErr) {
          lastDispatchError = enqueueErr;
          promises.push(Promise.reject(enqueueErr));
        }
      }
    }

    const deliveryTurnKey = ownerEntry?.id || deferredOwnerState?.commitKey || "";
    if (enqueuedCount > 0) {
      if (cleanRequestId && this.deliveryJournal && typeof this.deliveryJournal.markDelivered === "function") {
        try {
          journalReceipt = this.deliveryJournal.markDelivered(cleanRequestId, {
            turnId: deliveryTurnKey,
            channel: deliveryMode,
          });
        } catch {
          // Journal persistence failure must not break message delivery
        }
      }
      this._emitHookEvent("session.message.delivered", {
        chatId: chat.id,
        projectId: chat.projectId || "",
        requestId: cleanRequestId,
        delivery: deliveryMode,
        ownerEntryId: deliveryTurnKey,
        targetMemberIds: targets.map((t) => t.id),
      });
    } else {
      const failReason = String(lastDispatchError?.message || "未找到可投递的目标成员");
      if (cleanRequestId && this.deliveryJournal && typeof this.deliveryJournal.markFailed === "function") {
        try {
          journalReceipt = this.deliveryJournal.markFailed(cleanRequestId, {
            code: "DELIVERY_REJECTED",
            reason: failReason,
            uncertain: false,
          });
        } catch {
          // Ignore journal error
        }
      }
      this._emitHookEvent("session.message.failed", {
        chatId: chat.id,
        projectId: chat.projectId || "",
        requestId: cleanRequestId,
        delivery: deliveryMode,
        error: failReason,
      });
    }

    await Promise.allSettled(promises);
    const resolvedOwnerEntry = ownerEntry || deferredOwnerState?.committedEntry || null;
    return {
      ownerEntry: resolvedOwnerEntry,
      queued: Boolean(allTargetsBusyOrQueued && !deferredOwnerState?.committedEntry),
      ...(cleanRequestId ? { requestId: cleanRequestId } : {}),
      ...(journalReceipt ? { receipt: journalReceipt } : {}),
      delivery: effectiveOwnerDelivery,
      ...(composerContextSummaries.length ? { composerContexts: composerContextSummaries } : {}),
      routedTargets: targets.map((t) => ({ memberId: t.id, role: t.role, label: t.label })),
      chat: this._formatChatForApi(chat),
    };
  }

  // MARK: - AskUserQuestion Lifecycle

  _normalizePendingQuestionsList(chatId, rawList) {
    if (!Array.isArray(rawList) || rawList.length === 0) return [];
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      if (item.status && item.status !== "pending") continue;
      const norm = normalizeAskUserQuestionPayload(item, {
        chatId,
        status: "pending",
      });
      if (!norm || norm.status !== "pending" || seen.has(norm.id)) continue;
      seen.add(norm.id);
      out.push(norm);
    }
    return out.slice(-MAX_PENDING_QUESTIONS);
  }

  _archiveQuestionRecord(chat, question, finalStatus, extra = {}) {
    if (!chat || !question) return null;
    if (!Array.isArray(chat.questionHistory)) chat.questionHistory = [];
    const now = Date.now();
    const record = {
      ...question,
      status: finalStatus,
      resolvedAt: now,
      ...extra,
    };
    chat.questionHistory.push(record);
    if (chat.questionHistory.length > MAX_QUESTION_HISTORY) {
      chat.questionHistory.splice(0, chat.questionHistory.length - MAX_QUESTION_HISTORY);
    }
    return record;
  }

  createUserQuestion(chatId, payload = {}, opts = {}) {
    const chat = this._requireChat(chatId);
    const desiredMemberId = String(opts.memberId || payload?.memberId || "").trim();
    const desiredMemberLabel = String(opts.memberLabel || payload?.memberLabel || "").trim();
    let member = desiredMemberId ? chat.members.find((m) => m.id === desiredMemberId) : null;
    if (!member && desiredMemberLabel) {
      member = this._resolveMemberRef(chat, desiredMemberLabel);
    }
    if (!member) {
      member = chat.members.find((m) => m.role === "moderator") || chat.members[0] || null;
    }

    const normalized = normalizeAskUserQuestionPayload(payload, {
      chatId: chat.id,
      memberId: desiredMemberId || member?.id || "",
      memberLabel: desiredMemberLabel || member?.label || "主管理",
      memberRole: String(opts.memberRole || payload?.memberRole || member?.role || "moderator").trim(),
      source: opts.source || payload?.source || "api",
      status: "pending",
      createdAt: opts.createdAt || Date.now(),
    });
    if (!normalized) {
      const err = new Error("无效的询问内容：至少需要包含 1 个有效问题");
      err.statusCode = 400;
      throw err;
    }
    // Always enforce chat ownership, pending status, and explicit actor/source overrides
    normalized.chatId = chat.id;
    normalized.status = "pending";
    if (opts.memberId) normalized.memberId = String(opts.memberId).trim();
    if (opts.memberLabel) normalized.memberLabel = String(opts.memberLabel).trim();
    if (opts.memberRole) normalized.memberRole = String(opts.memberRole).trim();
    if (opts.source === "group_action" || opts.source === "native_tool") {
      normalized.source = opts.source;
    }

    if (!Array.isArray(chat.pendingQuestions)) chat.pendingQuestions = [];
    chat.pendingQuestions = chat.pendingQuestions.filter((q) => q && q.status === "pending");
    if (chat.pendingQuestions.some((q) => q.id === normalized.id)) {
      normalized.id = generateAskUserQuestionId();
    }
    chat.pendingQuestions.push(normalized);
    while (chat.pendingQuestions.length > MAX_PENDING_QUESTIONS) {
      const evicted = chat.pendingQuestions.shift();
      if (evicted) {
        this._archiveQuestionRecord(chat, evicted, "superseded", {
          supersededBy: "capacity_limit",
          supersededAt: Date.now(),
        });
      }
    }

    chat.updatedAt = Date.now();
    this._emitChatUpdated(chat, { persist: opts.persist !== false });
    this._emit("user_question_created", {
      chatId: chat.id,
      chatTitle: chat.title || "",
      question: normalized,
    });
    this._emitHookEvent("session.request.opened", {
      requestType: "question",
      chatId: chat.id,
      projectId: chat.projectId || "",
      questionId: normalized.id,
      memberId: normalized.memberId,
      memberRole: normalized.memberRole,
    });
    return {
      question: normalized,
      chat: this._formatChatForApi(chat),
    };
  }

  async answerUserQuestion(chatId, questionId, body = {}, opts = {}) {
    const chat = this._requireChat(chatId);
    const qid = String(questionId || "").trim();
    if (!qid) {
      const err = new Error("缺少 questionId");
      err.statusCode = 400;
      throw err;
    }

    if (!Array.isArray(chat.pendingQuestions)) chat.pendingQuestions = [];
    const idx = chat.pendingQuestions.findIndex((q) => q && q.id === qid && q.status === "pending");
    if (idx < 0) {
      const hist = Array.isArray(chat.questionHistory)
        ? chat.questionHistory.find((h) => h && h.id === qid)
        : null;
      const err = hist
        ? new Error(`该询问已处理（状态：${hist.status}）`)
        : new Error(`询问不存在或已关闭: ${qid}`);
      err.statusCode = hist ? 409 : 404;
      throw err;
    }

    const prompt = chat.pendingQuestions[idx];
    const normalizedResponse = normalizeAskUserAnswers(prompt, body);
    const answerText = formatAskUserAnswerText(prompt, normalizedResponse);

    // Route back to the original asking member; fall back to moderator if removed
    let target = prompt.memberId ? chat.members.find((m) => m.id === prompt.memberId) : null;
    if (!target || target.engine === "mr_gateway") {
      target = chat.members.find((m) => m.role === "moderator") || chat.members[0] || null;
    }
    const routedFallback = Boolean(prompt.memberId && target && target.id !== prompt.memberId);

    // Mutate state atomically before triggering async member turn
    chat.pendingQuestions.splice(idx, 1);
    const answeredRecord = this._archiveQuestionRecord(chat, prompt, "answered", {
      answeredAt: Date.now(),
      response: normalizedResponse,
      routedMemberId: target?.id || "",
      routedMemberLabel: target?.label || "",
      routedFallback,
    });
    this._emitHookEvent("session.request.closed", {
      requestType: "question",
      chatId: chat.id,
      projectId: chat.projectId || "",
      questionId: qid,
      outcome: "answered",
      memberId: prompt.memberId || "",
    });

    chat.unreadCount = 0;

    const ownerEntry = this._appendTimeline(chat, {
      kind: "owner",
      sender: { memberId: "owner", role: "owner", label: "我", roleTag: "" },
      text: answerText,
      ...(target && target.role !== "moderator"
        ? { mentions: [{ memberId: target.id, label: target.label, role: target.role }] }
        : {}),
      meta: {
        askUserQuestionResponse: normalizedResponse,
      },
    });

    const targetPrompt = [
      `[用户已回答询问（id=${prompt.id}${prompt.title ? `，标题=${prompt.title}` : ""}）]`,
      answerText,
      routedFallback && prompt.memberLabel
        ? `（原提问成员「${prompt.memberLabel}」已不在群内，已自动转交给你继续推进）`
        : "",
      "请结合用户的上述选择继续推进任务。",
    ]
      .filter(Boolean)
      .join("\n");

    const runAsync = Boolean(opts.async ?? body?.async ?? false);
    const routedTarget = target
      ? { memberId: target.id, role: target.role, label: target.label, fallback: routedFallback }
      : null;

    let turnPromise = null;
    if (target) {
      turnPromise = this._enqueueMemberTurn(chat.id, target.id, {
        triggerPrompt: targetPrompt,
        fromLabel: "我",
        ownerEntryId: ownerEntry.id,
        interrupt: Boolean(opts.interrupt ?? body?.interrupt ?? false),
        clearQueue: Boolean(opts.clearQueue ?? body?.clearQueue ?? false),
        interruptReason: "收到用户对询问卡片的回复",
        isAutoHandoff: false,
      });
    }

    if (runAsync) {
      if (turnPromise) {
        turnPromise.catch((err) => {
          this.logger.error?.(`[collab] answerUserQuestion turn failed (${chat.id}/${qid}): ${err.message}`);
        });
      }
      return {
        question: answeredRecord,
        response: normalizedResponse,
        ownerEntry,
        routedTarget,
        queued: true,
        chat: this._formatChatForApi(chat),
      };
    }

    if (turnPromise) {
      await Promise.allSettled([turnPromise]);
    }
    return {
      question: answeredRecord,
      response: normalizedResponse,
      ownerEntry,
      routedTarget,
      queued: false,
      chat: this._formatChatForApi(chat),
    };
  }

  dismissUserQuestion(chatId, questionId, opts = {}) {
    const chat = this._requireChat(chatId);
    const qid = String(questionId || "").trim();
    if (!qid) {
      const err = new Error("缺少 questionId");
      err.statusCode = 400;
      throw err;
    }

    if (!Array.isArray(chat.pendingQuestions)) chat.pendingQuestions = [];
    const idx = chat.pendingQuestions.findIndex((q) => q && q.id === qid && q.status === "pending");
    if (idx < 0) {
      const hist = Array.isArray(chat.questionHistory)
        ? chat.questionHistory.find((h) => h && h.id === qid)
        : null;
      const err = hist
        ? new Error(`该询问已处理（状态：${hist.status}）`)
        : new Error(`询问不存在或已关闭: ${qid}`);
      err.statusCode = hist ? 409 : 404;
      throw err;
    }

    const [removed] = chat.pendingQuestions.splice(idx, 1);
    const reason = String(opts?.reason || "").trim().slice(0, 240);
    const dismissedRecord = this._archiveQuestionRecord(chat, removed, "dismissed", {
      dismissedAt: Date.now(),
      reason,
    });
    this._emitHookEvent("session.request.closed", {
      requestType: "question",
      chatId: chat.id,
      projectId: chat.projectId || "",
      questionId: qid,
      outcome: "dismissed",
      memberId: removed.memberId || "",
    });
    chat.updatedAt = Date.now();
    this._emitChatUpdated(chat, { persist: true });
    return {
      question: dismissedRecord,
      dismissed: true,
      chat: this._formatChatForApi(chat),
    };
  }

  _inferLegacyRetryContext(chat, member, failedMsg) {
    const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
    const failedIdx = timeline.findIndex((item) => item && item.id === failedMsg?.id);
    const searchEnd = failedIdx >= 0 ? failedIdx - 1 : timeline.length - 1;
    const memberLabel = String(member?.label || "").trim();
    const memberId = String(member?.id || "").trim();

    for (let i = searchEnd; i >= Math.max(0, searchEnd - 40); i--) {
      const ev = timeline[i];
      if (!ev) continue;
      if (ev.kind === "owner") {
        const mentions = Array.isArray(ev.mentions) ? ev.mentions : [];
        const mentionsMember =
          mentions.some((m) => m && (m.memberId === memberId || (memberLabel && m.label === memberLabel))) ||
          (memberLabel && String(ev.text || "").includes(`@${memberLabel}`));
        if (mentionsMember || (member?.role === "moderator" && mentions.length === 0)) {
          const text = String(ev.text || "").trim().slice(0, 4000);
          if (text || (Array.isArray(ev.attachments) && ev.attachments.length > 0)) return { triggerText: text, senderLabel: "我", ownerEntryId: String(ev.id || "") };
        }
      } else if (ev.kind === "member" && Array.isArray(ev.actions) && ev.actions.length > 0) {
        for (const act of ev.actions) {
          if (!act || act.ok === false) continue;
          const actLabel = String(act.label || "").trim();
          const actSummary = String(act.summary || "").trim();
          if (
            (act.type === "handoff" || act.type === "invite_role" || act.type === "allocate_roles") &&
            ((memberLabel && (actLabel.includes(memberLabel) || actSummary.includes(memberLabel))) ||
              (memberId && act.memberId === memberId))
          ) {
            const text = String(member?.currentTask || actSummary || ev.text || "").trim().slice(0, 4000);
            if (text) {
              return {
                triggerText: text,
                senderLabel: String(ev.sender?.label || "主管理").trim().slice(0, 80),
                ownerEntryId: "",
              };
            }
          }
        }
      }
    }

    const fallbackTask = String(member?.currentTask || "").trim().slice(0, 4000);
    return {
      triggerText: fallbackTask,
      senderLabel: member?.role === "moderator" ? "我" : "主管理",
      ownerEntryId: "",
    };
  }

  _reattachBatchTaskForRetry(chat, member, failedMsg = null, retryMeta = null) {
    const empty = { batchId: null, batchTaskId: "", batchTaskSummary: "" };
    if (!chat || !member) return empty;

    const findRunningBatchById = (bid) => {
      if (!bid) return null;
      const entry = this._activeBatches.get(bid);
      if (entry && entry.chatId === chat.id && entry.batch?.id === bid && entry.batch?.status === "running") {
        return entry.batch;
      }
      if (chat.activeDispatch?.id === bid && chat.activeDispatch.status === "running") {
        this._activeBatches.set(bid, { chatId: chat.id, batch: chat.activeDispatch });
        return chat.activeDispatch;
      }
      return null;
    };

    let targetBatch = null;
    let targetTask = null;

    if (retryMeta && typeof retryMeta === "object") {
      // Modern failed message carries explicit batch ownership metadata:
      // strictly match its exact batchId + batchTaskId and NEVER fall back to another running batch.
      const metaBatchId = String(retryMeta.batchId || "").trim();
      const metaTaskId = String(retryMeta.batchTaskId || "").trim();
      if (!metaBatchId || !metaTaskId) return empty;
      const b = findRunningBatchById(metaBatchId);
      const t = b?.tasks?.find((x) => x && x.taskId === metaTaskId && x.memberId === member.id);
      if (!b || !t || t.status !== "error") return empty;
      targetBatch = b;
      targetTask = t;
    } else {
      // Backwards-compatible fallback ONLY for historical failed messages without meta.retry.
      // Enforce temporal causality and ensure no newer failed message for this member supersedes failedMsg.
      const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
      const failedIdx = failedMsg?.id ? timeline.findIndex((ev) => ev && ev.id === failedMsg.id) : -1;
      if (failedIdx >= 0) {
        const hasNewerMemberFailure = timeline
          .slice(failedIdx + 1)
          .some((ev) => isRetryableFailedMemberMessage(ev) && ev.sender?.memberId === member.id);
        if (hasNewerMemberFailure) return empty;
      }
      const failedTs = Number(failedMsg?.ts || 0);
      const runningBatches = this._getRunningBatchesForChat(chat);
      for (let i = runningBatches.length - 1; i >= 0; i--) {
        const b = runningBatches[i];
        const t = (b.tasks || []).find((x) => {
          if (!x || x.memberId !== member.id || x.status !== "error") return false;
          const lowerBoundTs = Number(x.startedAt || b.createdAt || 0);
          if (failedTs > 0 && lowerBoundTs > 0 && failedTs < lowerBoundTs) return false;
          const finishedTs = Number(x.finishedAt || 0);
          if (failedTs > 0 && finishedTs > 0 && Math.abs(finishedTs - failedTs) > 5000) return false;
          return true;
        });
        if (t) {
          if (!this._activeBatches.has(b.id)) {
            this._activeBatches.set(b.id, { chatId: chat.id, batch: b });
          }
          targetBatch = b;
          targetTask = t;
          break;
        }
      }
    }

    if (!targetBatch || !targetTask) return empty;

    targetTask.status = "running";
    targetTask.finishedAt = 0;
    targetTask.resultSnippet = "";
    if (chat.checkpoint) {
      this._syncCheckpointActiveBatch(chat, chat.checkpoint);
    }
    return {
      batchId: targetBatch.id,
      batchTaskId: targetTask.taskId,
      batchTaskSummary: normalizeCurrentTask(retryMeta?.batchTaskSummary || targetTask.taskSummary || member.currentTask),
    };
  }

  _attachmentCtx() {
    return { formatAttachmentsForPrompt, formatChatRefsForPrompt, normalizeAttachments, getChat: (id) => this._getRawChat(id), getChatFilePath: (id) => this.getChatFilePath(id) };
  }

  _buildRetryFailedMessagePrompt(
    chat,
    member,
    failedMsg,
    { triggerText = "", senderLabel = "我", conversationId = "", planSteps = [], workLogSummary = "", attachments = [] } = {},
  ) {
    const failureReason = String(failedMsg?.text || "上次执行异常中断").replace(/\s+/g, " ").trim().slice(0, 400);
    const cleanOrigTask = appendMissingAttachmentBlocks(String(triggerText || "").trim().slice(0, 4000), chat, attachments, this._attachmentCtx());
    const normPlanSteps = normalizePlanSteps(planSteps);
    const cleanWorkLogSummary = String(workLogSummary || "").trim();

    const lines = [
      "【手动重试 · 从上次执行失败处继续】",
      `- 上次失败原因：${failureReason}`,
      conversationId
        ? `- 会话续跑模式：已复用原会话（${conversationId.slice(0, 12)}）继续上下文`
        : "- 会话续跑模式：原失败轮次未保留可复用会话 ID，已基于原任务与进展摘要继续执行",
    ];

    if (cleanOrigTask) {
      lines.push("", `【原任务（来自「${senderLabel || "我"}」）】`, cleanOrigTask);
    }

    const progressLines = [];
    if (normPlanSteps.length > 0) {
      progressLines.push(
        "- 失败前步骤清单：",
        ...normPlanSteps.map((s, idx) => `  ${idx + 1}. [${s.status}] ${s.title}`),
      );
    }
    if (cleanWorkLogSummary) {
      progressLines.push("- 失败前最近执行的工具/步骤摘要：", cleanWorkLogSummary);
    }
    if (progressLines.length > 0) {
      lines.push("", "【失败前已有进展】", ...progressLines);
    }

    lines.push(
      "",
      "请直接基于已有上下文与上述进展继续完成剩余工作，不要重头重复已经完成的步骤；若不确定中断前最后一步是否已生效，请先做轻量只读核查后再推进直至完整交付。",
    );

    return lines.join("\n");
  }

  async retryFailedMessage(chatId, msgId) {
    const cleanChatId = String(chatId || "").trim();
    const cleanMsgId = String(msgId || "").trim();
    const chat = this._getRawChat(cleanChatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${cleanChatId}`);
      err.statusCode = 404;
      throw err;
    }
    if (chat.status === "archived") {
      const err = new Error("已归档对话不支持重试消息");
      err.statusCode = 400;
      throw err;
    }
    if (!cleanMsgId) {
      const err = new Error("缺少目标消息 ID");
      err.statusCode = 400;
      throw err;
    }

    const msg = (chat.timeline || []).find((item) => item && item.id === cleanMsgId);
    if (!msg) {
      const err = new Error(`目标消息不存在: ${cleanMsgId}`);
      err.statusCode = 404;
      throw err;
    }
    if (!isRetryableFailedMemberMessage(msg)) {
      const err = new Error("仅支持重试成员执行失败的消息");
      err.statusCode = 400;
      throw err;
    }

    const senderMemberId = String(msg.sender?.memberId || "").trim();
    const member = (chat.members || []).find((m) => m && m.id === senderMemberId) || null;
    if (!member) {
      const err = new Error(`目标成员「${msg.sender?.label || senderMemberId || "未知"}」已不在当前协作群中，无法重试`);
      err.statusCode = 404;
      throw err;
    }
    if (member.engine !== "agy") {
      const err = new Error(`目标成员「${member.label}」不支持会话重试`);
      err.statusCode = 400;
      throw err;
    }

    const key = this._runtimeKey(chat.id, member.id);
    if (needsImmediateZombieSweep(this._runtimes.get(key), this._draining.has(key))) {
      this.sweepZombieBusyMembers({ zombieGraceMs: 0, skipDrainKeys: new Set([key]) });
    }
    const existingRt = this._runtimes.get(key);
    if (existingRt?.busy || existingRt?.inTurn || this._draining.has(key)) {
      const err = new Error(`「${member.label}」当前正在执行中，请等待本轮完成或先中止后再重试`);
      err.statusCode = 409;
      throw err;
    }

    const retryMeta = msg.meta?.retry && typeof msg.meta.retry === "object" ? msg.meta.retry : null;
    // Never backfill/resurrect retryMeta.conversationId when member.conversationId was cleared
    // (e.g. by forkChat, resetMemberContext, compactMemberContext, provider switch, or resume fallback).
    // member.conversationId is the single source of truth for the member's currently valid conversation.
    const targetConvId = String(member.conversationId || "").trim();

    const prevSession = this._sessions.get(key);
    if (prevSession && (!prevSession.alive || (targetConvId && prevSession.conversationId !== targetConvId))) {
      this._sessions.delete(key);
      try {
        prevSession.close?.({ immediate: true });
      } catch {
        // Ignore close errors
      }
    }

    const legacyCtx = !retryMeta?.triggerText && !retryMeta?.attachments?.length ? this._inferLegacyRetryContext(chat, member, msg) : null;
    const origTask = String(retryMeta?.triggerText || legacyCtx?.triggerText || "").trim().slice(0, 4000);
    const senderLabel = String(retryMeta?.senderLabel || legacyCtx?.senderLabel || "我").trim().slice(0, 80);
    const ownerEntryId = String(retryMeta?.ownerEntryId || legacyCtx?.ownerEntryId || "");
    const retryAttachments = resolveJobAttachments(chat, { ownerEntryId, attachments: retryMeta?.attachments }, { normalizeAttachments });
    const workLogSummary = buildWorkLogSummaryForCheckpoint(msg.workLog);
    const planSteps = normalizePlanSteps(retryMeta?.planSteps || []);
    const batchInfo = this._reattachBatchTaskForRetry(chat, member, msg, retryMeta);

    const retryPrompt = this._buildRetryFailedMessagePrompt(chat, member, msg, {
      triggerText: origTask,
      senderLabel,
      conversationId: targetConvId,
      planSteps,
      workLogSummary,
      attachments: retryAttachments,
    });

    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "重试执行", roleTag: "" },
      text: targetConvId
        ? `已手动重试「@${member.label}」的失败任务，正在复用原会话 ${targetConvId.slice(0, 8)} 继续执行...`
        : `已手动重试「@${member.label}」的失败任务，正在基于上下文继续执行...`,
      level: "info",
      meta: {
        eventType: "collab_message_retry",
        sourceMsgId: msg.id,
        memberId: member.id,
        memberLabel: member.label,
        reusedConversationId: Boolean(targetConvId),
        ...(targetConvId ? { conversationId: targetConvId } : {}),
        ...(batchInfo.batchId ? { batchId: batchInfo.batchId, batchTaskId: batchInfo.batchTaskId } : {}),
      },
    });

    const turnPromise = this._enqueueMemberTurn(chat.id, member.id, {
      triggerPrompt: retryPrompt,
      originalTriggerPrompt: origTask,
      attachments: retryAttachments,
      fromLabel: senderLabel || "我",
      ownerEntryId,
      replyToForAnswer: retryMeta?.replyToForAnswer || null,
      interrupt: false,
      clearQueue: false,
      isAutoHandoff: Boolean(retryMeta?.isAutoHandoff),
      isVerificationEscalation: Boolean(retryMeta?.isVerificationEscalation),
      modeOverride: String(retryMeta?.modeOverride || ""),
      mrContext: retryMeta?.mrContext || null,
      batchId: batchInfo.batchId || null,
      batchTaskId: batchInfo.batchTaskId || "",
      batchTaskSummary: batchInfo.batchTaskSummary || "",
      isRetryTurn: true,
      retryWorkLogSummary: workLogSummary,
    });
    turnPromise.catch((err) => {
      this.logger.warn?.(`[collab] retried turn failed for ${chat.id}/${member.id} (${msg.id}): ${err.message}`);
    });

    return {
      ok: true,
      retried: true,
      msgId: msg.id,
      memberId: member.id,
      memberLabel: member.label,
      conversationId: targetConvId,
      reusedConversationId: Boolean(targetConvId),
      batchReattached: Boolean(batchInfo.batchId),
      chat: this._formatChatForApi(chat),
      _turnPromise: turnPromise,
    };
  }

  // MARK: - Group Snapshot & Agy Member Execution

  _buildChatContextSnapshot(chat, currentMember, excludeMsgId = "") {
    const lines = [];
    const workspace = this._resolveChatWorkspace(chat);
    const wsTag = workspace?.name ? ` | workspace=${workspace.name}` : "";
    lines.push(`[协作对话] title=${chat.title} | id=${chat.id} | defaultCwd=${this.getEffectiveCwd(chat, currentMember)}${wsTag}`);
    const wsFolders = Array.isArray(workspace?.folders) ? workspace.folders : [];
    if (wsFolders.length > 0) {
      lines.push(`[工作区目录] ${wsFolders.join(", ")}`);
    }
    if (chat.previewDomain) {
      lines.push(`[本对话专属预览域名] https://${chat.previewDomain}（严禁直接执行默认 pnpm run dev；请按本域名启动或 bind_preview_port）`);
    }
    if (chat.worktree?.worktreePath && isExistingDir(chat.worktree.worktreePath)) {
      lines.push(`[工作区 Worktree] ${chat.worktree.worktreePath} (branch=${chat.worktree.branch || "?"})`);
    }
    if (chat.linkedSession?.sessionId) {
      const ls = chat.linkedSession;
      const senderInfo = ls.lastSenderName
        ? ` | 最近触发者=${ls.lastSenderName}${ls.lastSenderId ? `(uid=${ls.lastSenderId}${ls.lastSenderType ? `, ${ls.lastSenderType}` : ""})` : ""}`
        : "";
      const msgInfo = ls.lastMsgId ? ` | 最近触发消息ID=${ls.lastMsgId}` : "";
      const channelInfo = ls.channel ? ` | 通道=${ls.channel}` : "";
      lines.push(
        `[关联外部会话] sessionId=${ls.sessionId} | 名称=${ls.sessionTitle || ls.sessionId}${channelInfo}${senderInfo}${msgInfo} | 收口自动回发=${ls.autoReplyOnComplete ? "开启" : "关闭"}`,
      );
    }

    const effScaling = this._getEffectiveScaling(chat);
    const devs = (chat.members || []).filter((m) => m.role === "dev");
    const qas = (chat.members || []).filter((m) => m.role === "qa");
    const devBusy = devs.filter((m) => this._runtimes.get(this._runtimeKey(chat.id, m.id))?.busy).length;
    const qaBusy = qas.filter((m) => this._runtimes.get(this._runtimeKey(chat.id, m.id))?.busy).length;
    const dynCount = (chat.members || []).filter((m) => m.dynamic && !m.builtin && m.role !== "moderator").length;
    lines.push(
      `[团队动态扩缩容状态] ${effScaling.enabled ? "已开启" : "已关闭"} | 研发 ${devs.length}/${effScaling.maxDev} (运行中=${devBusy}, 空闲=${Math.max(0, devs.length - devBusy)}) | 测试 ${qas.length}/${effScaling.maxQa} (运行中=${qaBusy}, 空闲=${Math.max(0, qas.length - qaBusy)}) | 动态角色 ${dynCount}/${effScaling.maxTotalDynamic}`,
    );

    if (chat.activeDispatch && Array.isArray(chat.activeDispatch.tasks) && chat.activeDispatch.tasks.length > 0) {
      const b = chat.activeDispatch;
      const doneCnt = b.tasks.filter((t) => t.status === "done").length;
      lines.push(`\n[当前并行分工批次] ${b.title} (id=${b.id}, status=${b.status}, 进度=${doneCnt}/${b.tasks.length})${b.reason ? ` | 理由=${b.reason}` : ""}`);
      for (const t of b.tasks) {
        const scopeStr = t.ownedPaths?.length ? ` | 负责=${t.ownedPaths.join(",")}` : "";
        const specStr = t.specialty ? ` (${t.specialty})` : "";
        lines.push(`  - @${t.memberLabel}${specStr} [${t.status}]${scopeStr}${t.taskSummary ? ` | 任务=${t.taskSummary.slice(0, 80)}` : ""}`);
      }
    }
    const extraRunningBatches = this._getRunningBatchesForChat(chat).filter((b) => b.id !== chat.activeDispatch?.id);
    for (const b of extraRunningBatches) {
      const doneCnt = (b.tasks || []).filter((t) => t.status === "done").length;
      lines.push(`\n[其他进行中的并行批次] ${b.title} (id=${b.id}, status=${b.status}, 进度=${doneCnt}/${b.tasks.length})${b.reason ? ` | 理由=${b.reason}` : ""}`);
      for (const t of b.tasks || []) {
        const scopeStr = t.ownedPaths?.length ? ` | 负责=${t.ownedPaths.join(",")}` : "";
        const specStr = t.specialty ? ` (${t.specialty})` : "";
        lines.push(`  - @${t.memberLabel}${specStr} [${t.status}]${scopeStr}${t.taskSummary ? ` | 任务=${t.taskSummary.slice(0, 80)}` : ""}`);
      }
    }

    const activeBrowserWatches = this.deps.browserWatcher
      ? this.deps.browserWatcher.listWatches(chat.id)
      : [];
    const activeWatchesBlock = formatActiveWatchesPromptBlock(activeBrowserWatches);
    if (activeWatchesBlock) {
      lines.push(`\n${activeWatchesBlock}`);
    }

    lines.push(`\n[当前群成员 (${chat.members.length})]`);
    for (const m of chat.members) {
      const selfMark = m.id === currentMember.id ? " ← 你" : "";
      const memberProgress = this._computeMemberProgress(chat, m);
      const progressText = formatProgressInlineSummary(memberProgress);
      const progressInfo = progressText ? ` | 进度=${progressText}` : "";
      if (m.role === "mr_review" && m.engine === "mr_gateway" && m.mr) {
        const cp = m.mr.checkpointsSummary
          ? `卡点=${m.mr.checkpointsSummary.allPass ? "全过" : "未过"} 核准=${(m.mr.checkpointsSummary.approvedUsers || []).join(",") || "无"}`
          : "卡点=待查";
        const dev = this._findPairedDev(chat, m);
        const inboundName = firstNonEmpty(m.mr.lastInboundSender?.name);
        const inboundInfo = inboundName ? ` | 最近反馈方=${inboundName}` : "";
        lines.push(
          `  - @${m.label} (${m.roleTag}, id=${m.id}) | ${m.mr.repoName} !${m.mr.mrId} | repoId=${m.mr.repoId} | 分支=${m.mr.sourceBranch}->${m.mr.targetBranch} | status=${m.status}${progressInfo} | round=${m.mr.round || 0} | 评审人=${m.mr.currentReviewer?.name || "待分派"}${inboundInfo} | autoMerge=${m.mr.autoMerge} | 对应研发=${dev ? `@${dev.label}` : "未绑定"} | ${cp} | url=${m.mr.mrUrl}`,
        );
      } else {
        const key = this._runtimeKey(chat.id, m.id);
        const rt = this._runtimes.get(key);
        const qLen = (this._queues.get(key) || []).length;
        let statusDesc = m.status || "idle";
        if (rt?.busy) {
          const sec = rt.startedAt ? Math.max(0, Math.round((Date.now() - rt.startedAt) / 1000)) : 0;
          const act = String(rt.lastActivity || "处理中").replace(/\s+/g, " ").slice(0, 60);
          statusDesc = `busy(已运行 ${sec}s, 当前=${act}, 排队=${qLen}条)`;
        } else if (qLen > 0) {
          statusDesc = `${statusDesc}(排队=${qLen}条)`;
        }
        const peerInfo =
          m.role === "mr_review" && m.peerMr
            ? ` | 目标=${m.peerMr.repoName || ""}${m.peerMr.mrId ? ` !${m.peerMr.mrId}` : ""}${m.peerMr.sourceBranch ? ` 分支=${m.peerMr.sourceBranch}${m.peerMr.headSha ? `@${m.peerMr.headSha}` : ""}` : ""}${m.peerMr.author ? ` 作者=${m.peerMr.author}` : ""}${m.worktreePath ? ` 隔离worktree=${m.worktreePath}` : ""}${m.peerMr.mrUrl ? ` url=${m.peerMr.mrUrl}` : ""}`
            : "";
        const specInfo = m.specialty ? ` | 专长=${m.specialty}` : "";
        const pathsInfo = Array.isArray(m.ownedPaths) && m.ownedPaths.length > 0 ? ` | 负责范围=${m.ownedPaths.join(",")}` : "";
        const taskInfo = m.currentTask ? ` | 当前任务=${m.currentTask.slice(0, 80)}` : "";
        const dynTag = m.dynamic ? " [动态分配]" : "";
        lines.push(
          `  - @${m.label} (${m.roleTag}, id=${m.id})${dynTag}${selfMark} | status=${statusDesc}${progressInfo}${specInfo}${pathsInfo}${taskInfo} | cwd=${this.getEffectiveCwd(chat, m)}${peerInfo}`,
        );
      }
    }

    // Incremental group chat messages since currentMember.lastSeenMsgId (reverse scan: O(delta))
    const timeline = chat.timeline || [];
    let startIdx = 0;
    if (currentMember.lastSeenMsgId) {
      for (let i = timeline.length - 1; i >= 0; i--) {
        if (timeline[i]?.id === currentMember.lastSeenMsgId) {
          startIdx = i + 1;
          break;
        }
      }
    }
    const delta = timeline
      .slice(startIdx)
      .filter((e) => e && e.id !== excludeMsgId && e.sender?.memberId !== currentMember.id)
      .slice(-20);

    if (delta.length > 0) {
      lines.push(`\n[自你上次发言以来的群聊动态 (${delta.length} 条)]`);
      for (const ev of delta) {
        const t = new Date(ev.ts || Date.now()).toTimeString().slice(0, 8);
        const who = ev.sender?.label || "系统";
        const sub = ev.subtitle ? `[${ev.subtitle}]` : "";
        const body = [String(ev.text || "").replace(/\s+/g, " ").slice(0, 320), formatDeltaAttachmentTag(ev.attachments)].filter(Boolean).join(" ");
        lines.push(`  - [${t}] ${who}${sub}: ${body}`);
      }
    }

    return lines.join("\n");
  }

  async _prepareDevWorktreeIfNeeded(chat, member, mrMember = null) {
    const wtMgr = this.deps.worktreeManager;
    if (!wtMgr || member.role !== "dev") return;
    const key = this._runtimeKey(chat.id, member.id);
    const rt = this._getRuntime(chat.id, member.id);

    // Case 1: MR-bound dev member without prepared worktree on sourceBranch
    if (mrMember?.mr?.sourceBranch && !member.worktreePath) {
      rt.lastActivity = `正在准备 MR !${mrMember.mr.mrId} 代码工作目录 (${mrMember.mr.sourceBranch})...`;
      this._emitMemberProgressDelta(chat, member);
      this._emitChatUpdated(chat, { deltaCovered: true });
      const wt = await wtMgr.prepareWorktree({
        ownerId: key,
        repoName: mrMember.mr.repoName,
        repoId: mrMember.mr.repoId,
        mrId: mrMember.mr.mrId,
        sourceBranch: mrMember.mr.sourceBranch,
        inputWorktreePath: mrMember.mr.inputWorktreePath || member.cwd || chat.defaultCwd,
        inputRepoPath: mrMember.mr.inputRepoPath || member.repoPath || "",
      });
      member.repoPath = wt.repoPath;
      member.worktreePath = wt.worktreePath;
      member.ownedWorktree = wt.ownedWorktree;
      member.cwd = wt.worktreePath;
      if (chat.worktree?.worktreePath && !isExistingDir(chat.worktree.worktreePath, { bypassCache: true })) {
        chat.worktree = null;
      }
      const chatBaseCwd = String(chat.defaultCwd || this._resolveChatWorkspace(chat)?.folders?.[0] || "").trim();
      const matchesChatRepo =
        !chatBaseCwd ||
        isSameNormalizedPath(chatBaseCwd, wt.repoPath) ||
        isSameNormalizedPath(chatBaseCwd, wt.worktreePath) ||
        (wt.repoPath && isSameOrInsideNormalizedPath(chatBaseCwd, wt.repoPath));
      if (!chat.defaultCwd) {
        chat.defaultCwd = wt.ownedWorktree && wt.repoPath ? wt.repoPath : wt.worktreePath;
      }
      if (!member.isolateWorktree && !chat.worktree && wt.ownedWorktree && matchesChatRepo) {
        chat.worktree = {
          repoPath: wt.repoPath,
          worktreePath: wt.worktreePath,
          branch: mrMember.mr.sourceBranch,
          owned: true,
        };
      }
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "Worktree", roleTag: "" },
        text: `为「${member.label}」就绪工作目录：${wt.note}`,
      });
      wtMgr.startDepsWarmup(key, wt.worktreePath, {
        ownedWorktree: wt.ownedWorktree,
        onStateChange: (warming) => {
          rt.depsWarming = warming;
          this._refreshMemberProgress(chat, member);
          this._emitMemberProgressDelta(chat, member);
          this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
        },
      });
      return;
    }

    // Case 2: Non-MR dev member
    const targetCwd = member.cwd || chat.defaultCwd;
    if (!member.worktreePath && targetCwd) {
      // 2a. Explicit opt-in per-member isolated worktree
      if (member.isolateWorktree) {
        const gitInfo = await wtMgr.inspectGitDir?.(targetCwd).catch(() => null);
        const forcedOccupied = new Set([...this.getOccupiedRepoPaths(key), ...(gitInfo?.repoRoot ? [gitInfo.repoRoot] : [targetCwd])]);
        const iso = await wtMgr.ensureConflictFreeWorktree({
          ownerId: key,
          cwd: targetCwd,
          occupiedPaths: forcedOccupied,
          slug: `${chat.id.slice(-8)}-${member.id.slice(-6)}`,
        });
        if (iso.isolated && iso.worktreePath) {
          member.repoPath = iso.repoPath;
          member.worktreePath = iso.worktreePath;
          member.ownedWorktree = true;
          member.cwd = iso.worktreePath;
          this._appendTimeline(chat, {
            kind: "system",
            sender: { memberId: "system", role: "system", label: "Worktree", roleTag: "" },
            text: `为「${member.label}」创建独立隔离 worktree：${iso.worktreePath}`,
          });
          wtMgr.startDepsWarmup(key, iso.worktreePath, {
            ownedWorktree: true,
            onStateChange: (warming) => {
              rt.depsWarming = warming;
              this._refreshMemberProgress(chat, member);
              this._emitMemberProgressDelta(chat, member);
              this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
            },
          });
        }
        return;
      }

      // 2b. Collaborative sibling dev in the same chat: share chat-level worktree if already isolated for this repo,
      //     otherwise check cross-chat occupation only (exclude current chat.id so siblings share one workspace).
      const resolvedTarget = path.resolve(targetCwd);
      const chatBaseCwd = String(chat.defaultCwd || this._resolveChatWorkspace(chat)?.folders?.[0] || "").trim();
      const isChatSharedTarget =
        !member.cwd ||
        Boolean(chatBaseCwd && isSameNormalizedPath(chatBaseCwd, resolvedTarget));
      const prepKey = isChatSharedTarget
        ? `${chat.id}::${resolvedTarget}`
        : `${chat.id}::${member.id}::${resolvedTarget}`;
      const runSharedPrep = async () => {
        const gitInfo = await wtMgr.inspectGitDir?.(targetCwd).catch(() => null);
        const targetRepoRoot = gitInfo?.repoRoot ? wtMgr.safeRealpath?.(gitInfo.repoRoot) || path.resolve(gitInfo.repoRoot) : "";

        // Discard stale chat-level worktree reference if its directory was already deleted on disk
        if (chat.worktree?.worktreePath && !isExistingDir(chat.worktree.worktreePath, { bypassCache: true })) {
          chat.worktree = null;
        }

        // Reuse existing chat-level worktree if targeting the same repo (or already pointing inside it)
        if (chat.worktree?.worktreePath) {
          const chatWtReal = wtMgr.safeRealpath?.(chat.worktree.worktreePath) || path.resolve(chat.worktree.worktreePath);
          const chatRepoReal = chat.worktree.repoPath
            ? wtMgr.safeRealpath?.(chat.worktree.repoPath) || path.resolve(chat.worktree.repoPath)
            : "";
          const targetReal = wtMgr.safeRealpath?.(resolvedTarget) || resolvedTarget;
          if (
            targetReal === chatWtReal ||
            (targetRepoRoot && chatRepoReal && targetRepoRoot === chatRepoReal) ||
            (!member.cwd && chat.worktree.worktreePath)
          ) {
            return {
              repoPath: chat.worktree.repoPath,
              worktreePath: chat.worktree.worktreePath,
              sharedChatOwned: true,
              isolated: true,
              createdNow: false,
              note: "",
            };
          }
        }

        const matchesChatRepo =
          !member.cwd ||
          Boolean(
            chatBaseCwd &&
              (isSameNormalizedPath(chatBaseCwd, resolvedTarget) ||
                (targetRepoRoot && isSameOrInsideNormalizedPath(chatBaseCwd, targetRepoRoot))),
          );
        const canAttachToChat = !chat.worktree && matchesChatRepo;
        const otherChatOccupied = this.getOccupiedRepoPaths(chat.id);
        const slugBase = canAttachToChat ? chat.id.slice(-10) : `${chat.id.slice(-8)}-${member.id.slice(-6)}`;
        const iso = await wtMgr.ensureConflictFreeWorktree({
          ownerId: canAttachToChat ? chat.id : key,
          cwd: targetCwd,
          occupiedPaths: otherChatOccupied,
          slug: slugBase,
        });
        if (iso.isolated && iso.worktreePath) {
          const attachToChat = canAttachToChat && !chat.worktree;
          if (attachToChat) {
            chat.worktree = {
              repoPath: iso.repoPath,
              worktreePath: iso.worktreePath,
              branch: gitInfo?.branch || "HEAD",
              owned: true,
            };
          }
          if (iso.note) {
            this._appendTimeline(chat, {
              kind: "system",
              sender: { memberId: "system", role: "system", label: "Worktree", roleTag: "" },
              text: iso.note,
            });
          }
          return {
            repoPath: iso.repoPath,
            worktreePath: iso.worktreePath,
            sharedChatOwned: attachToChat,
            isolated: true,
          };
        }
        return { isolated: false, worktreePath: "", repoPath: iso.repoPath || "", sharedChatOwned: false };
      };

      let prepPromise = this._pendingWorktreePrep.get(prepKey);
      if (!prepPromise) {
        prepPromise = runSharedPrep().finally(() => {
          if (this._pendingWorktreePrep.get(prepKey) === prepPromise) {
            this._pendingWorktreePrep.delete(prepKey);
          }
        });
        this._pendingWorktreePrep.set(prepKey, prepPromise);
      }
      const res = await prepPromise;
      if (res?.isolated && res.worktreePath) {
        member.repoPath = res.repoPath;
        member.worktreePath = res.worktreePath;
        member.ownedWorktree = !res.sharedChatOwned;
        member.cwd = res.worktreePath;
        const warmOwnerKey = res.sharedChatOwned ? chat.id : key;
        wtMgr.startDepsWarmup(warmOwnerKey, res.worktreePath, {
          ownedWorktree: true,
          onStateChange: (warming) => {
            rt.depsWarming = warming;
            this._refreshMemberProgress(chat, member);
            this._emitMemberProgressDelta(chat, member);
            this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
          },
        });
      }
    }
  }

  /**
   * Prepare or refresh a strictly isolated detached worktree for reviewing someone else's MR
   * (used for running unit tests & isolated preview server E2E without touching the main checkout).
   */
  async preparePeerMrWorktree(
    chatId,
    {
      memberId = "",
      mrUrl = "",
      repoId = "",
      mrId = "",
      repoName = "",
      sourceBranch = "",
      repoPath = "",
      waitForDeps = true,
      depsWaitMs = 45000,
    } = {},
  ) {
    const chat = this._requireChat(chatId);
    const wtMgr = this.deps.worktreeManager;
    if (!wtMgr) throw new Error("Worktree 管理器不可用");

    const preParsed = parseGenericReviewInput({ url: mrUrl, repoId, mrId, repoName }, this.pluginHost);
    const reqMrIdHint = String(mrId || preParsed.mrId || "").trim();
    const member =
      (memberId && chat.members.find((m) => m.id === memberId)) ||
      chat.members.find((m) => m.role === "mr_review" && m.engine === "agy" && !(reqMrIdHint && m.peerMr?.mrId && String(m.peerMr.mrId) !== reqMrIdHint)) ||
      null;
    const peer = member?.peerMr || {};
    const parsed = parseGenericReviewInput(
      { url: mrUrl || peer.mrUrl || "", repoId: repoId || peer.repoId || "", mrId: mrId || peer.mrId || "", repoName: repoName || peer.repoName || "" },
      this.pluginHost,
    );

    let resolvedRepoId = String(repoId || parsed.repoId || peer.repoId || "").trim();
    let resolvedMrId = String(mrId || parsed.mrId || peer.mrId || "").trim();
    let resolvedRepoName = String(repoName || parsed.repoName || peer.repoName || "").trim();
    let resolvedBranch = String(sourceBranch || peer.sourceBranch || "").trim();

    if ((!resolvedBranch || !resolvedRepoName) && resolvedRepoId && resolvedMrId && this.deps.mrGateway?.fetchMrDetail) {
      try {
        const detail = await this.deps.mrGateway.fetchMrDetail(resolvedRepoId, resolvedMrId);
        if (detail && typeof detail === "object") {
          if (!resolvedBranch) resolvedBranch = String(detail.sourceBranch || detail.source_branch || "").trim();
          if (!resolvedRepoName) {
            resolvedRepoName = String(detail.repoName || detail.projectName || detail.sourceRepoName || "").trim();
          }
        }
      } catch (err) {
        this.logger.warn?.(`[collab] preparePeerMrWorktree fetchMrDetail failed for !${resolvedMrId}: ${err.message}`);
      }
    }

    if (!resolvedBranch) {
      throw new Error("缺少 PR/MR 源分支（sourceBranch），请提供 sourceBranch 或有效的评审链接（含 repoId 与 mrId）");
    }

    const ownerKey = member ? this._runtimeKey(chat.id, member.id) : `${chat.id}:peer_mr${resolvedMrId ? `:${resolvedMrId}` : ""}`;
    const rt = member ? this._getRuntime(chat.id, member.id) : null;
    if (rt) {
      rt.lastActivity = `正在准备 MR ${resolvedMrId ? `!${resolvedMrId}` : resolvedBranch} 隔离 Worktree (${resolvedBranch})...`;
      if (member) this._emitMemberProgressDelta(chat, member);
      this._emitChatUpdated(chat, { deltaCovered: Boolean(member) });
    }

    const wt = await wtMgr.prepareWorktree({
      ownerId: ownerKey,
      repoName: resolvedRepoName,
      repoId: resolvedRepoId,
      mrId: resolvedMrId,
      sourceBranch: resolvedBranch,
      inputRepoPath: String(repoPath || member?.repoPath || member?.cwd || chat.defaultCwd || "").trim(),
      forceIsolated: true,
      slug: resolvedMrId ? `peer-mr-${resolvedMrId}` : `peer-${chat.id.slice(-8)}`,
    });

    if (member) {
      const prevCwd = String(member.cwd || "");
      clearPeerWorktreeRef(chat, wt.worktreePath);
      member.repoPath = wt.repoPath;
      member.worktreePath = wt.worktreePath;
      member.ownedWorktree = Boolean(wt.ownedWorktree);
      member.cwd = wt.worktreePath;
      if (member.role === "mr_review" && member.engine === "agy") {
        member.peerMr = {
          ...(member.peerMr || {}),
          repoId: resolvedRepoId,
          mrId: resolvedMrId,
          repoName: resolvedRepoName || path.basename(wt.repoPath || ""),
          sourceBranch: resolvedBranch,
          headSha: wt.headSha || "",
        };
      }
      if (!isSameNormalizedPath(prevCwd, wt.worktreePath)) this._recycleIdleMemberSession(chat, member);
    } else {
      recordChatPeerWorktree(chat, { worktreePath: wt.worktreePath, repoPath: wt.repoPath, repoId: resolvedRepoId, mrId: resolvedMrId, repoName: resolvedRepoName || path.basename(wt.repoPath || ""), sourceBranch: resolvedBranch, headSha: wt.headSha || "", ownedWorktree: Boolean(wt.ownedWorktree), ownerKey, createdAt: Date.now() });
    }

    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "Worktree", roleTag: "" },
      text: `为「${member?.label || "MR 评审"}」就绪他人 MR 隔离 Worktree（${resolvedBranch}${wt.headSha ? ` @ ${wt.headSha}` : ""}）：${wt.note}`,
      meta: { worktreePath: wt.worktreePath, sourceBranch: resolvedBranch, headSha: wt.headSha || "" },
    });

    wtMgr.startDepsWarmup(ownerKey, wt.worktreePath, {
      ownedWorktree: Boolean(wt.ownedWorktree),
      onStateChange: (warming) => {
        if (rt) {
          rt.depsWarming = warming;
          if (member) {
            this._refreshMemberProgress(chat, member);
            this._emitMemberProgressDelta(chat, member);
          }
          this._emitChatUpdated(chat, { persist: false, deltaCovered: Boolean(member) });
        }
      },
    });

    if (waitForDeps && wtMgr.isWarming(ownerKey)) {
      if (rt) {
        rt.lastActivity = "等待隔离 Worktree 离线依赖预装完成...";
        if (member) {
          this._refreshMemberProgress(chat, member);
          this._emitMemberProgressDelta(chat, member);
        }
        this._emitChatUpdated(chat, { persist: false, deltaCovered: Boolean(member) });
      }
      await wtMgr.waitForDepsWarmup(ownerKey, { capMs: Math.max(5000, Number(depsWaitMs || 45000)) });
    }

    return {
      ok: true,
      worktreePath: wt.worktreePath,
      repoPath: wt.repoPath,
      sourceBranch: resolvedBranch,
      headSha: wt.headSha || "",
      ownedWorktree: Boolean(wt.ownedWorktree),
      depsWarming: wtMgr.isWarming(ownerKey),
      note: wt.note,
      chat: this._formatChatForApi(chat),
      ...(member ? { member: this._formatMemberForApi(chat, member) } : {}),
    };
  }

  _ensureMemberSession(chat, member, modeOverride = "", { modelOverride = "", effortOverride = "" } = {}) {
    const key = this._runtimeKey(chat.id, member.id);
    const existing = this._sessions.get(key);
    if (existing && existing.alive) return existing;

    const resumeId = member.conversationId || "";
    const effectiveCwd = this.getEffectiveCwd(chat, member);
    const addDirs = this.getEffectiveAddDirs(chat, member, effectiveCwd);
    const effectivePermissionMode = this._getEffectivePermissionMode(chat, member);
    const effectiveModel = String(modelOverride || this.getEffectiveModel(member, chat) || "").trim();
    const effectiveEffort = String(effortOverride || member.effort || "").trim();
    const args = buildAgyArgs({
      model: effectiveModel,
      effort: effectiveEffort,
      mode: modeOverride || member.mode || "auto",
      permissionMode: effectivePermissionMode, permissionProfile: resolveMemberPermissionProfile(member),
      printTimeout: this._config.printTimeout,
      extraArgs: this.getEffectiveExtraArgs(),
      addDirs,
      resumeConversationId: resumeId,
    });
    const env = this._buildMemberEnv(chat, member);
    const rawAgyBin = this._resolveProviderRuntimeOverrides(DEFAULT_PROVIDER_ID).bin || this._config.agyBin;
    const agyBin = resolveCanonicalProviderBin(DEFAULT_PROVIDER_ID, { bin: rawAgyBin, env });
    let session = null;
    const earlyConvIds = [];
    const isMemberLive = () => Boolean(this._isChatLive(chat) && chat.members?.some((m) => m?.id === member.id));
    session = this.sessionFactory({
      role: member.role, chatId: chat.id, memberId: member.id,
      provider: normalizeProviderId(member.provider), permissionMode: effectivePermissionMode, permissionProfile: resolveMemberPermissionProfile(member),
      agyBin, model: effectiveModel, effort: effectiveEffort,
      mode: modeOverride || member.mode || "auto", args, cwd: effectiveCwd, addDirs,
      extraArgs: this.getEffectiveExtraArgs(), env, resumeConversationId: resumeId,
      interactivePermission: shouldEnableInteractivePermission(this.permissionGuard, effectivePermissionMode),
      onConversationId: (convId) => {
        if (!session && !isMemberLive()) return void earlyConvIds.push(convId);
        this._recordMemberConversationId(chat, member, convId, session);
      },
    });
    if (earlyConvIds.length > 0 || !isMemberLive()) {
      for (const cid of new Set([...earlyConvIds, session?.conversationId])) if (cid) this._recordMemberConversationId(chat, member, cid, session);
      return session;
    }
    this._sessions.set(key, session);
    if (resumeId) this._primed.add(key);
    if (session?.conversationId) this._recordMemberConversationId(chat, member, session.conversationId, session);
    return session;
  }

  async _acquireMemberSession(chat, member, modeOverride = "", { modelOverride = "", effortOverride = "" } = {}) {
    const key = this._runtimeKey(chat.id, member.id);
    const existing = this._sessions.get(key);
    if (existing && existing.alive) {
      return { session: existing, hitType: "warm", acquireMs: 0 };
    }
    if (existing) this._sessions.delete(key);

    if (this._usesCustomSessionFactory || !this.sessionPoolManager) {
      const t0 = Date.now();
      const session = this._ensureMemberSession(chat, member, modeOverride, { modelOverride, effortOverride });
      return { session, hitType: "cold", acquireMs: Math.max(0, Date.now() - t0) };
    }

    const resumeId = member.conversationId || "";
    const profile = this._buildPoolProfileForMember(chat, member, {
      model: modelOverride,
      effort: effortOverride,
      mode: modeOverride,
    });
    const hasRegisteredFactory =
      typeof this.sessionPoolManager._resolveFactory === "function"
        ? Boolean(this.sessionPoolManager._resolveFactory(DEFAULT_PROVIDER_ID))
        : false;
    const acquired = await this.sessionPoolManager.acquire({
      provider: DEFAULT_PROVIDER_ID,
      profile,
      resumeConversationId: resumeId,
      ...(hasRegisteredFactory ? {} : { sessionFactory: (p) => this._createPooledSessionForProfile(p) }),
    });
    const session = acquired.session;
    this._pooledSessionMeta.set(session, {
      provider: DEFAULT_PROVIDER_ID,
      profileKey: acquired.profileKey || profile.profileKey,
    });
    this._sessions.set(key, session);
    if (resumeId) this._primed.add(key);
    if (session?.conversationId) {
      this._recordMemberConversationId(chat, member, session.conversationId, session);
    }
    return {
      session,
      hitType: acquired.hitType || "cold",
      acquireMs: Number.isFinite(Number(acquired.acquireMs)) ? Number(acquired.acquireMs) : 0,
    };
  }

  async _enqueueMemberTurn(
    chatId,
    memberId,
    {
      jobId = "",
      queuedAt = 0,
      triggerPrompt,
      originalTriggerPrompt = "",
      fromLabel = "我",
      ownerEntryId = "",
      replyToForAnswer = null,
      interrupt = false,
      clearQueue = false,
      interruptReason = "收到新的优先消息，打断当前执行轮次",
      isAutoHandoff = false,
      isVerificationEscalation = false,
      modeOverride = "",
      mrContext = null,
      batchId = null,
      batchTaskId = "",
      batchTaskSummary = "",
      isRecoveryTurn = false,
      resumeAttempts = 0,
      recoveryItem = null,
      isRetryTurn = false,
      retryWorkLogSummary = "",
      attachments = [],
      mentionedMembers = [],
      tierClassificationPrompt = "",
      skipIncrementalMemoryRecall = false,
      deferDrain = false,
      delivery = "queue",
      deferredOwnerState = null,
    } = {},
  ) {
    const chat = this._getRawChat(chatId);
    const member = chat?.members?.find((m) => m.id === memberId);
    if (!chat || !member) throw new Error(`目标成员不存在: ${chatId}/${memberId}`);
    if (member.engine !== "agy") {
      return this._handleMessageToMrGateway(chat, member, {
        text: triggerPrompt,
        fromLabel,
        replyTo: replyToForAnswer,
      });
    }

    const key = this._runtimeKey(chatId, memberId);
    // Opportunistic zombie busy recovery before scheduling onto a wedged member
    if (needsImmediateZombieSweep(this._runtimes.get(key), this._draining.has(key))) {
      this.sweepZombieBusyMembers({ zombieGraceMs: 0, skipDrainKeys: new Set([key]) });
    }
    const shouldInterruptNow = Boolean(interrupt) && Boolean(this._runtimes.get(key)?.inTurn || this._runtimes.get(key)?.busy);

    const droppedBatchTasks = [];
    if (clearQueue) {
      const existing = this._queues.get(key);
      if (Array.isArray(existing) && existing.length > 0) {
        const dropped = existing.splice(0, existing.length);
        for (const j of dropped) {
          if (j.batchId && j.batchTaskId) {
            droppedBatchTasks.push({ batchId: j.batchId, taskId: j.batchTaskId });
          }
          try {
            j.resolve?.({ aborted: true, cleared: true });
          } catch {}
        }
      }
    }

    const jobPromise = new Promise((resolve, reject) => {
      if (!this._queues.has(key)) this._queues.set(key, []);
      const targetQueue = this._queues.get(key);
      const requestedJobId = typeof jobId === "string" ? jobId.trim() : "";
      const resolvedJobId =
        requestedJobId && !targetQueue.some((item) => item && item.id === requestedJobId)
          ? requestedJobId
          : this._nextId("qjob");
      const cleanOriginalPrompt =
        isRetryTurn || isRecoveryTurn ? String(originalTriggerPrompt || "") : String(originalTriggerPrompt || triggerPrompt || "");
      const resolvedQueuedAt =
        Number.isFinite(Number(queuedAt)) && Number(queuedAt) > 0 ? Number(queuedAt) : Date.now();
      const job = {
        id: resolvedJobId,
        triggerPrompt,
        originalTriggerPrompt: cleanOriginalPrompt,
        fromLabel,
        ownerEntryId,
        replyToForAnswer,
        isAutoHandoff,
        isVerificationEscalation: Boolean(isVerificationEscalation),
        modeOverride,
        mrContext,
        batchId: batchId || null,
        batchTaskId: String(batchTaskId || ""),
        batchTaskSummary: normalizeCurrentTask(batchTaskSummary),
        isRecoveryTurn: Boolean(isRecoveryTurn),
        resumeAttempts: Math.max(0, Number(resumeAttempts || 0)),
        recoveryItem: recoveryItem || null,
        isRetryTurn: Boolean(isRetryTurn),
        retryWorkLogSummary: String(retryWorkLogSummary || "").slice(0, 1200),
        attachments: Array.isArray(attachments) ? attachments : [],
        mentionedMembers: Array.isArray(mentionedMembers) ? mentionedMembers : [],
        tierClassificationPrompt: String(tierClassificationPrompt || ""),
        skipIncrementalMemoryRecall: Boolean(skipIncrementalMemoryRecall),
        delivery: normalizeQueueDeliveryMode(delivery),
        deferredOwnerState: deferredOwnerState || null,
        queuedAt: resolvedQueuedAt,
        snippet: buildJobSnippet({ snippet: "", originalTriggerPrompt: cleanOriginalPrompt, triggerPrompt }, attachments),
        resolve,
        reject,
      };
      // Interrupting jobs jump to the front of the queue so they execute immediately once aborted
      if (interrupt) {
        targetQueue.unshift(job);
      } else {
        targetQueue.push(job);
      }
      if (!deferDrain) {
        this._syncCheckpointQueues(chat, memberId);
        this._emitChatUpdated(chat, { deltaCovered: true });
        this._emitChatBusyMetaDelta(chat);
      }
    });

    for (const item of droppedBatchTasks) {
      this._settleBatchTask(chat, item.batchId, item.taskId, "aborted", "排队任务被新优先指令清空");
    }

    if (shouldInterruptNow) {
      await this.abortMemberTurn(chatId, memberId, interruptReason, { clearQueue: false });
    }
    if (!deferDrain) {
      void this._drainMemberQueue(chatId, memberId);
    }
    return jobPromise;
  }

  async _drainMemberQueue(chatId, memberId) {
    const key = this._runtimeKey(chatId, memberId);
    if (this._draining.has(key)) return;
    if (this._stopping || this._stopped) return;
    const drainToken = ++this._seq;
    this._draining.add(key);
    this._drainTokens.set(key, drainToken);

    try {
      while (!this._stopping && !this._stopped && this._drainTokens.get(key) === drainToken) {
        const queue = this._queues.get(key);
        if (!queue || queue.length === 0) break;
        const activeCompact = this._activeCompacts.get(key);
        if (activeCompact?.promise) {
          await activeCompact.promise.catch(() => {});
          continue;
        }
        const chat = this._getRawChat(chatId);
        const member = chat?.members?.find((m) => m.id === memberId);
        if (!chat || !member) {
          queue.length = 0;
          break;
        }
        const job = queue.shift();
        if (job.deferredOwnerState) {
          commitDeferredOwnerEntry(chat, job, (draft) => this._appendTimeline(chat, draft));
        }
        const trigger = job.ownerEntryId && chat.timeline.findLast((entry) => entry.id === job.ownerEntryId);
        const scheduled = chat.automationMeta && trigger === chat.timeline.find((entry) => entry.kind === "owner");
        const ownerEntry = trigger?.kind === "owner" && !trigger.meta?.externalInbound && !scheduled ? trigger : null;
        const startedAt = Date.now();
        const maxVerifyAttempts = this._getVerifyMaxAttempts();
        let lastProgressEmit = 0;
        let lastCheckpointPersistAt = startedAt;
        let lastPersistedToolDoneCount = 0;
        let verifyAttempts = 0;
        let repairPrompt = "";
        let resumeFallbackUsed = false;
        let resumeFallbackPrompt = "";
        let lastCapturedWorkLog = [];
        const carriedDeferred = member.role === "moderator" ? [] : null;
        const carriedHandoffTargets = new Set();
        const carriedAllocatedBatches = [];

        member.status = "running";
        if (job.batchTaskSummary) {
          member.currentTask = job.batchTaskSummary;
        }
        const rt = this._getRuntime(chatId, memberId);
        rt.aborted = false;
        rt.zombieRecoveredAt = 0;
        rt.busy = true;
        rt.inTurn = true;
        rt.preparingTurn = true;
        rt.finalizingTurn = false;
        rt.turnSeq = ++this._seq;
        const currentTurnSeq = rt.turnSeq;
        if (member.role === "moderator") {
          this._autoReflowState.beginModeratorTurn(chat.id, {
            turnSeq: rt.turnSeq,
            startedAt,
            hadActiveWorkersAtStart:
              this._hasOtherActiveNonModeratorAgyWork(chat, "") || this._getRunningBatchesForChat(chat).length > 0,
            isAutoHandoffTurn: Boolean(job?.isAutoHandoff),
          });
        }
        rt.startedAt = startedAt;
        rt.lastProgressAt = startedAt;
        rt.lastActivity = job.isRecoveryTurn
          ? `${member.label} 正在从断点恢复上下文并继续执行...`
          : job.isRetryTurn
            ? `${member.label} 正在继续原对话重试执行...`
            : `${member.label} 正在思考...`;
        rt.liveWorkLog = [];
        rt.planSteps = [];
        rt.progress = null;
        rt.verification = createVerificationState({
          status: "idle",
          attempts: 0,
          maxAttempts: maxVerifyAttempts,
        });
        rt.activeBatchId = job.batchId || null;
        rt.activeTaskId = job.batchTaskId || "";
        this._setCheckpointInFlight(chat, member, job, {
          startedAt,
          verifyAttempts: 0,
          lastActivity: rt.lastActivity,
          planSteps: rt.planSteps,
          workLog: [],
        });
        this._refreshMemberProgress(chat, member);
        const turnStartMeta = this._buildChatMetaPatch(chat);
        this._emitChatMetaDelta(
          chat,
          {
            members: turnStartMeta?.members,
            teamStats: turnStartMeta?.teamStats,
            busyCount: turnStartMeta?.busyCount,
            busy: turnStartMeta?.busy,
            recovery: turnStartMeta?.recovery,
          },
          chat.updatedAt,
        );
        this._emitChatUpdated(chat, { deltaCovered: true });
        this._emitHookEvent("session.turn.started", {
          chatId: chat.id,
          projectId: chat.projectId || "",
          memberId: member.id,
          memberLabel: member.label,
          role: member.role,
          provider: normalizeProviderId(member.provider),
          turnId: `${rt.turnSeq}`,
        });

        let worktreePrepared = false;
        let checkpointCaptured = false;
        let turnCheckpointId = "";
        const turnCheckpointRef = { id: "", msgEntry: null };
        const turnTelemetry = {
          provider: normalizeProviderId(member.provider),
          model: "",
          role: member.role,
          tier: "single_action",
          fastPathUsed: false,
          hitType: "unknown",
          acquireMs: null,
          firstTokenAt: 0,
          dispatchStartedAt: startedAt,
          promptEstimatedTokens: null,
          promptLegacyTokens: null,
          snapshotTokens: null,
          memoryRecall: null,
          recorded: false,
        };
        const recordTurnTelemetry = ({ failed = false } = {}) => {
          if (turnTelemetry.recorded) return;
          turnTelemetry.recorded = true;
          const nowMs = Date.now();
          const totalMs = Math.max(0, nowMs - turnTelemetry.dispatchStartedAt);
          const ttftMs =
            turnTelemetry.firstTokenAt > 0
              ? Math.max(0, turnTelemetry.firstTokenAt - turnTelemetry.dispatchStartedAt)
              : failed
                ? null
                : totalMs;
          try {
            this.perfMetrics.recordTurn({
              chatId: chat.id,
              memberId: member.id,
              turnId: job.id || "",
              provider: turnTelemetry.provider,
              model: turnTelemetry.model || this.getEffectiveModel(member, chat) || "unknown",
              role: turnTelemetry.role,
              tier: turnTelemetry.tier,
              fastPathUsed: turnTelemetry.fastPathUsed,
              hitType: turnTelemetry.hitType,
              acquireMs: turnTelemetry.acquireMs,
              ttftMs,
              totalMs,
              promptEstimatedTokens: turnTelemetry.promptEstimatedTokens,
              promptLegacyTokens: turnTelemetry.promptLegacyTokens,
              snapshotTokens: turnTelemetry.snapshotTokens,
            });
          } catch {
            // Telemetry must never break turn lifecycle
          }
        };

        while (true) {
          let hadLiveSessionBefore = false;
          let attemptedResumeId = "";
          let activeSession = null, lateTurnConvId = "";
          let turnSessionReusable = false;
          let packsBeforeTurn = undefined;
          let packsUpdatedInTurn = false;
          let memIdsBeforeTurn = undefined;
          let memIdsUpdatedInTurn = false;
          let injectedMemoriesBeforeTurn = undefined;
          let memLogUpdatedInTurn = false;
          let wasPrimedBeforeTurn = false;
          try {
            if (this._stopping || this._stopped) {
              rt.busy = false;
              rt.inTurn = false;
              job.resolve({ interruptedForRestart: true });
              break;
            }
            if (this._drainTokens.get(key) !== drainToken || isZombieRecoveredTurn(rt, currentTurnSeq)) {
              job.resolve({ aborted: true, zombieRecovered: true });
              break;
            }
            ensureTurnRunningState(member, rt, { preparingTurn: true });

            // Prepare worktree lazily once per job if this is a dev role
            if (!worktreePrepared && member.role === "dev") {
              worktreePrepared = true;
              const linkedMr =
                (job.mrContext?.mrMemberId && chat.members.find((m) => m.id === job.mrContext.mrMemberId)) ||
                chat.members.find(
                  (m) => m.role === "mr_review" && m.engine === "mr_gateway" && m.pairedDevMemberId === member.id,
                ) ||
                null;
              await this._prepareDevWorktreeIfNeeded(chat, member, linkedMr);
              const warmKey = this.deps.worktreeManager?.isWarming(key)
                ? key
                : this.deps.worktreeManager?.isWarming(chat.id)
                  ? chat.id
                  : "";
              if (warmKey) {
                rt.lastActivity = "等待独立 worktree 离线依赖预装完成...";
                this._refreshMemberProgress(chat, member);
                this._emitMemberProgressDelta(chat, member);
                this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
                await this.deps.worktreeManager.waitForDepsWarmup(warmKey, { capMs: 25000 });
              }
            }

            if (this._stopping || this._stopped) {
              rt.busy = false;
              rt.inTurn = false;
              job.resolve({ interruptedForRestart: true });
              break;
            }
            if (this._drainTokens.get(key) !== drainToken || isZombieRecoveredTurn(rt, currentTurnSeq)) {
              job.resolve({ aborted: true, ...(!this._isChatLive(chat) ? { deleted: true } : !chat.members?.some((m) => m?.id === member.id) ? { removed: true } : { zombieRecovered: true }) });
              break;
            }

            if (rt.aborted) {
              rt.busy = false;
              rt.inTurn = false;
              job.resolve({ aborted: true });
              break;
            }

            if (!this._isChatLive(chat) || !chat.members?.some((m) => m?.id === member.id)) {
              rt.busy = false;
              rt.inTurn = false;
              rt.startedAt = 0;
              rt.lastProgressAt = 0;
              rt.lastActivity = "";
              rt.liveWorkLog = [];
              rt.activeBatchId = null;
              rt.activeTaskId = "";
              job.resolve({ aborted: true, ...(this._isChatLive(chat) ? { removed: true } : { deleted: true }) });
              break;
            }
            if (this._drainTokens.get(key) !== drainToken || isZombieRecoveredTurn(rt, currentTurnSeq)) {
              job.resolve({ aborted: true, zombieRecovered: true });
              break;
            }
            member.status = "running"; rt.busy = true; rt.inTurn = true; rt.preparingTurn = true; rt.finalizingTurn = false;

            const memberProvider = normalizeProviderId(member.provider);
            const isExternalProvider = memberProvider !== DEFAULT_PROVIDER_ID;
            const effectiveCwd = this.getEffectiveCwd(chat, member);
            const effectivePermissionMode = this._getEffectivePermissionMode(chat, member);
            const workspace = this._resolveChatWorkspace(chat);
            const rawCfg = this.deps.getRawConfig?.() || {};

            // 1. Fast-routing task tier classification & optional opt-in model tiering
            const tierInfo = classifyTaskTier({
              prompt: job.tierClassificationPrompt || job.originalTriggerPrompt || job.triggerPrompt || "",
              chat,
              member,
              attachments: Array.isArray(job.attachments) ? job.attachments : [],
              mentionedMembers: Array.isArray(job.mentionedMembers) ? job.mentionedMembers : [],
            });
            rt.lastTierInfo = tierInfo;
            const tierConfigMerged = {
              ...rawCfg,
              ...(rawCfg?.autoModelTiering === undefined && this._config.autoModelTiering !== undefined
                ? { autoModelTiering: this._config.autoModelTiering }
                : {}),
              collab: {
                ...(rawCfg?.collab && typeof rawCfg.collab === "object" ? rawCfg.collab : {}),
                ...(rawCfg?.collab?.autoModelTiering === undefined && this._config.autoModelTiering !== undefined
                  ? { autoModelTiering: this._config.autoModelTiering }
                  : {}),
              },
            };
            const tieredModelRes = resolveTieredModelConfig(tierConfigMerged, {
              role: member.role,
              tier: tierInfo.tier,
              member,
              provider: memberProvider,
            });
            const effectiveModel = tieredModelRes.applied
              ? tieredModelRes.model
              : this.getEffectiveModel(member, chat);
            const effectiveEffort = tieredModelRes.applied
              ? tieredModelRes.effort
              : String(member.effort || "").trim();
            const memberContextWindowMax = this._resolveMemberContextWindowMax(member, chat, effectiveModel);

            turnTelemetry.provider = memberProvider;
            turnTelemetry.model = effectiveModel;
            turnTelemetry.tier = tierInfo.tier;
            turnTelemetry.fastPathUsed = Boolean(tierInfo.fastPathDirect || tierInfo.skipModeratorWrapup);

            // 2. Non-blocking async pre-turn code snapshot (never awaits on critical LLM dispatch path)
            if (
              !checkpointCaptured &&
              this.checkpointManager &&
              (member.role === "dev" || member.role === "custom")
            ) {
              checkpointCaptured = true;
              const shouldSkipCp =
                Boolean(tierInfo.skipPreTurnCheckpoint) ||
                effectivePermissionMode === "readonly" ||
                !hasGitDirInAncestors(effectiveCwd);
              const cpTurnId = job.id || "";
              const cpMsgId = job.ownerEntryId || chat.timeline[chat.timeline.length - 1]?.id || "";
              const cpSummary = job.snippet || member.currentTask || `${member.label} 轮次前快照`;
              const scheduledCp = this.asyncCheckpointScheduler.schedulePreTurnSnapshot({
                chatId: chat.id,
                memberId: member.id,
                cwd: effectiveCwd,
                skip: shouldSkipCp,
                createSnapshotFn: () =>
                  this.checkpointManager.captureSnapshot({
                    chatId: chat.id,
                    turnId: cpTurnId,
                    messageId: cpMsgId,
                    memberId: member.id,
                    memberLabel: member.label,
                    cwd: effectiveCwd,
                    summary: cpSummary,
                    kind: "turn",
                  }),
                onCompleted: (cp) => {
                  if (!cp?.id || !cp.isGitRepo || !this._isChatLive(chat)) return;
                  turnCheckpointId = cp.id;
                  turnCheckpointRef.id = cp.id;
                  chat.checkpoints = Array.isArray(chat.checkpoints) ? chat.checkpoints : [];
                  if (!chat.checkpoints.some((item) => item && item.id === cp.id)) {
                    chat.checkpoints.push({
                      id: cp.id,
                      memberId: cp.memberId,
                      memberLabel: cp.memberLabel,
                      messageId: cp.messageId,
                      summary: cp.summary,
                      branch: cp.branch,
                      changedFilesCount: cp.changedFilesCount,
                      canRewind: cp.canRewind,
                      createdAt: cp.createdAt,
                    });
                    if (chat.checkpoints.length > 50) {
                      chat.checkpoints = chat.checkpoints.slice(-50);
                    }
                  }
                  if (turnCheckpointRef.msgEntry && !turnCheckpointRef.msgEntry.checkpointId) {
                    turnCheckpointRef.msgEntry.checkpointId = cp.id;
                    if (turnCheckpointRef.msgEntry.meta && typeof turnCheckpointRef.msgEntry.meta === "object") {
                      turnCheckpointRef.msgEntry.meta.checkpointId = cp.id;
                    }
                    this._persistChat(chat, { urgent: false, debounceMs: 80 });
                  }
                },
                onError: (cpErr) => {
                  this.logger.warn?.(
                    `[collab] pre-turn snapshot skipped (${chat.id}/${member.label}): ${cpErr?.message || cpErr}`,
                  );
                },
              });
              // Compatibility guard for legacy unit tests that pair a real CheckpointManager with a
              // 0ms synchronous disk-mutating mock sessionFactory without opting into async checkpointing.
              const needsSyncCompatForLegacyMock =
                this._usesCustomSessionFactory &&
                !this._hasCustomAsyncCheckpointScheduler &&
                this._asyncPreTurnCheckpoint !== true &&
                this.checkpointManager instanceof CheckpointManager &&
                this.checkpointManager.captureSnapshot === CheckpointManager.prototype.captureSnapshot;
              if (needsSyncCompatForLegacyMock && scheduledCp?.scheduled && scheduledCp.promise) {
                await scheduledCp.promise.catch(() => {});
              }
            }

            const hadLocalLiveBefore = !isExternalProvider && Boolean(this._sessions.get(key)?.alive);
            attemptedResumeId = !hadLocalLiveBefore ? String(member.conversationId || "").trim() : "";
            // If member.conversationId was externally switched to a different untracked conversation
            // (e.g. resuming a legacy conversation ID), discard stale pack tracking BEFORE session acquire
            // can record the new conversationId.
            if (attemptedResumeId) {
              const trackedConvId = this._injectedCapabilityPackConvIds.get(key) || "";
              if (trackedConvId && trackedConvId !== attemptedResumeId) {
                this._injectedCapabilityPacks.delete(key);
                this._injectedCapabilityPackConvIds.delete(key);
                this._injectedMemoryIds.delete(key);
                delete member.injectedCapabilityPacks;
                member.injectedMemoryIds = [];
              }
            }
            let session = null;
            if (!isExternalProvider) {
              const acquired = await this._acquireMemberSession(chat, member, job.modeOverride, {
                modelOverride: effectiveModel,
                effortOverride: effectiveEffort,
              });
              session = acquired.session;
              turnTelemetry.hitType = acquired.hitType || "cold";
              turnTelemetry.acquireMs = acquired.acquireMs;
              hadLiveSessionBefore = hadLocalLiveBefore || acquired.hitType === "warm";
              if (hadLiveSessionBefore) attemptedResumeId = "";
            } else {
              hadLiveSessionBefore = false;
            }
            activeSession = session;

            // 3. Layered on-demand prompt compilation & incremental capability pack injection
            const activeBrowserWatches = this.deps.browserWatcher
              ? this.deps.browserWatcher.listWatches(chat.id)
              : [];
            const effectiveTriggerText = String(job.originalTriggerPrompt || job.triggerPrompt || "");
            const legacyFullPrompt = Boolean(
              rawCfg?.legacyFullPrompt === true ||
                rawCfg?.collab?.legacyFullPrompt === true ||
                this._config.legacyFullPrompt === true,
            );
            wasPrimedBeforeTurn = this._primed.has(key);
            const promptParts = [];

            packsBeforeTurn = Array.isArray(member.injectedCapabilityPacks) ? [...member.injectedCapabilityPacks] : undefined;
            memIdsBeforeTurn = Array.isArray(member.injectedMemoryIds) ? [...member.injectedMemoryIds] : undefined;
            injectedMemoriesBeforeTurn = Array.isArray(chat.injectedMemories) ? chat.injectedMemories.map((m) => ({ ...m })) : undefined;
            memLogUpdatedInTurn = false;
            const isLegacyUntrackedResume =
              !isExternalProvider && Boolean(attemptedResumeId) && !Array.isArray(member.injectedCapabilityPacks);
            const emitMemoryDeltaIfNeeded = (res) => {
              if (res?.newlyInjectedIds?.length > 0) {
                this._recordMemberInjectedMemoryIds(chat, key, member, res.newlyInjectedIds, { persist: true });
                memIdsUpdatedInTurn = true;
              }
              if (res?.addedLogEntries) {
                memLogUpdatedInTurn = true;
                this._emitChatMetaDelta(chat, { injectedMemories: chat.injectedMemories }, chat.updatedAt);
                this._emitChatUpdated(chat, { persist: true, deltaCovered: true });
              }
            };

            if (!wasPrimedBeforeTurn) {
              let memRes = null;
              try {
                memRes = runTurnMemoryRecall({
                  memoryStore: this.deps.memoryStore, memoryConfig: this._memoryConfig, rawConfig: rawCfg,
                  chat, member, effectiveTriggerText, wasPrimedBeforeTurn: false,
                  memberInjectedIds: this._getMemberInjectedMemoryIds(key, member, chat), logger: this.logger,
                });
                turnTelemetry.memoryRecall = memRes.diagnostics;
                emitMemoryDeltaIfNeeded(memRes);
              } catch (memErr) {
                this.logger.warn?.(`[collab] memory retrieval failed for ${member.label}: ${memErr.message}`);
              }

              const packSet = this._getMemberInjectedCapabilityPacks(key, member);
              const compiledPrompt = buildRoleSystemPrompt(chat, member, {
                workspace,
                pluginHost: this.pluginHost,
                config: rawCfg,
                triggerPrompt: effectiveTriggerText,
                activeWatches: activeBrowserWatches,
                retrievedMemories: memRes?.retrieved || null,
                injectedPacks: packSet,
                lockedUseStatus: this.deps.lockedUseManager?.getStatusSummary?.() || null,
                compactMode: !legacyFullPrompt,
                returnMeta: true,
              });
              // Record immediately so self-check retries or restart + --resume never duplicate L1 packs.
              this._recordMemberInjectedCapabilityPacks(chat, key, member, compiledPrompt.newlyInjectedPacks || [], { persist: true });
              packsUpdatedInTurn = true;
              if (attemptedResumeId) this._injectedCapabilityPackConvIds.set(key, attemptedResumeId);
              turnTelemetry.promptEstimatedTokens = compiledPrompt.estimatedTokens;
              turnTelemetry.promptLegacyTokens = compiledPrompt.legacyBaselineTokens;

              promptParts.push(compiledPrompt.prompt);
              if (member.compactedSummary) {
                promptParts.push(`【上阶段上下文压缩交接摘要（/compact）】\n${member.compactedSummary}`);
              }
              if (memRes?.promptText) promptParts.push(memRes.promptText);
            } else {
              let incMemRes = null;
              try {
                incMemRes = runTurnMemoryRecall({
                  memoryStore: this.deps.memoryStore, memoryConfig: this._memoryConfig, rawConfig: rawCfg,
                  chat, member, effectiveTriggerText, wasPrimedBeforeTurn: true,
                  isVerificationRetry: verifyAttempts > 0, isResumeFallback: Boolean(resumeFallbackPrompt),
                  skipIncrementalRecall: Boolean(job.skipIncrementalMemoryRecall),
                  memberInjectedIds: this._getMemberInjectedMemoryIds(key, member, chat), logger: this.logger,
                });
                turnTelemetry.memoryRecall = incMemRes.diagnostics;
                emitMemoryDeltaIfNeeded(incMemRes);
              } catch (memErr) {
                this.logger.warn?.(`[collab] incremental memory retrieval failed for ${member.label}: ${memErr.message}`);
              }
              if (incMemRes?.promptText) promptParts.push(incMemRes.promptText);

              const packSet = this._getMemberInjectedCapabilityPacks(key, member);
              const incCap = compileIncrementalCapabilityPrompt({
                chat, member, workspace, triggerPrompt: effectiveTriggerText,
                activeWatches: activeBrowserWatches, retrievedMemories: incMemRes?.retrieved || null, injectedPacks: packSet,
                lockedUseStatus: this.deps.lockedUseManager?.getStatusSummary?.() || null,
              });
              if (incCap.prompt) {
                promptParts.push(incCap.prompt);
                this._recordMemberInjectedCapabilityPacks(chat, key, member, incCap.newlyInjectedPacks || [], { persist: true });
                packsUpdatedInTurn = true;
                turnTelemetry.promptEstimatedTokens = estimateTokenCount(incCap.prompt);
              }
              if (isLegacyUntrackedResume) {
                // Resumed sessions from older builds may predate the App scheduling protocol; backfill once.
                const backfill = packSet.has("automation") ? [] : ["automation"];
                if (backfill.length > 0) promptParts.push(AUTOMATION_ACTION_PROMPT);
                this._recordMemberInjectedCapabilityPacks(chat, key, member, backfill, { persist: true });
                packsUpdatedInTurn = true;
              }
              if (attemptedResumeId) this._injectedCapabilityPackConvIds.set(key, attemptedResumeId);
            }

            // 4. Hash-Diff incremental chat context snapshot (skips redundant static blocks on follow-up turns)
            const extraRunningBatches = this._getRunningBatchesForChat(chat);
            const deltaSnap = this._contextDelta.buildSnapshot({
              chat,
              member,
              excludeMsgId: job.ownerEntryId || "",
              runtimeLookup: (cid, mid) => {
                const r = this._runtimes.get(this._runtimeKey(cid, mid));
                return r?.progress?.source === "phase" ? { ...r, progress: sanitizeMemberProgress(r.progress, chat.members?.find((x) => x?.id === mid)) } : r;
              },
              queueLookup: (cid, mid) => (this._queues.get(this._runtimeKey(cid, mid)) || []).length,
              workspace,
              activeWatches: activeBrowserWatches,
              activeBatches: extraRunningBatches,
              forceFull: !wasPrimedBeforeTurn || Boolean(job.isRecoveryTurn || resumeFallbackPrompt),
            });
            turnTelemetry.snapshotTokens = deltaSnap.estimatedTokens;
            if (!deltaSnap.isEmpty && deltaSnap.text) {
              const snapshotText = deltaSnap.text.replace(/^\[扩缩容\]/m, "[团队动态扩缩容状态]");
              promptParts.push(`=== 当前协作群状态与增量消息 ===\n${snapshotText}`);
            }

            if (verifyAttempts > 0 && repairPrompt) {
              const origBriefBase = String(job.originalTriggerPrompt || job.triggerPrompt || "").trim().slice(0, 600);
              const jobAtts = !wasPrimedBeforeTurn || resumeFallbackPrompt ? resolveJobAttachments(chat, job, { fallbackItem: job.recoveryItem, normalizeAttachments }) : [];
              const origBrief = jobAtts.length ? appendMissingAttachmentBlocks(origBriefBase, chat, jobAtts, this._attachmentCtx()) : origBriefBase;
              promptParts.push(
                `=== 系统完工自检续跑指令（第 ${verifyAttempts}/${maxVerifyAttempts} 次） ===\n` +
                  (origBrief ? `原任务（来自「${job.fromLabel}」）：${origBrief}\n\n` : "") +
                  repairPrompt,
              );
            } else if (resumeFallbackPrompt) {
              promptParts.push(resumeFallbackPrompt);
            } else {
              promptParts.push(`=== 来自「${job.fromLabel}」的新消息 / 指令 ===\n${job.triggerPrompt}`);
            }
            const fullPrompt = promptParts.join("\n\n");

            rt.lastProgressAt = Date.now();
            rt.liveUsage = null;
            rt.liveStreamingText = "";
            rt.liveThinkingText = "";
            rt.liveStreamSeq = 0;
            let prevEmittedWorkLog = [];
            const handleTurnProgress = (p) => {
              if (this._stopping || this._stopped || rt.aborted || this._drainTokens.get(key) !== drainToken || isZombieRecoveredTurn(rt, currentTurnSeq)) return;
              const approvalChanged = syncTurnApprovalProgress(rt, p);
              rt.lastProgressAt = Date.now();
              const incomingConvId = String(p?.conversationId || session?.conversationId || "").trim();
              if (incomingConvId) {
                this._recordMemberConversationId(chat, member, incomingConvId, session);
              }
              if (p?.summary) rt.lastActivity = p.summary;

              // Real-time text/thinking token streaming delta (immediate emit, no full-chat serialization)
              const rawTextDelta = typeof p?.textDelta === "string" ? p.textDelta : "";
              const thinkingDelta = typeof p?.thinkingDelta === "string" ? p.thinkingDelta : "";
              const isReset = Boolean(p?.reset);
              if (isReset) {
                rt.liveStreamingText = "";
                rt.liveThinkingText = "";
                rt.liveStreamSeq = 0;
              }
              const prevStreamingText = String(rt.liveStreamingText || "");
              let effectiveTextDelta = rawTextDelta;
              if (!effectiveTextDelta && typeof p?.accumulatedText === "string") {
                if (
                  p.accumulatedText.length > prevStreamingText.length &&
                  p.accumulatedText.startsWith(prevStreamingText)
                ) {
                  effectiveTextDelta = p.accumulatedText.slice(prevStreamingText.length);
                }
              }
              if (typeof p?.accumulatedText === "string") {
                rt.liveStreamingText = p.accumulatedText;
              } else if (effectiveTextDelta) {
                rt.liveStreamingText = `${rt.liveStreamingText || ""}${effectiveTextDelta}`;
              }
              if (thinkingDelta) {
                rt.liveThinkingText = `${rt.liveThinkingText || ""}${thinkingDelta}`;
              }
              if (effectiveTextDelta || thinkingDelta) {
                if (!turnTelemetry.firstTokenAt) {
                  turnTelemetry.firstTokenAt = Date.now();
                }
                const prevSeq = Number(rt.liveStreamSeq || 0);
                const isFirstStreamFrame = prevSeq === 0 || isReset;
                const nextSeq = isReset ? 1 : prevSeq + 1;
                rt.liveStreamSeq = nextSeq;
                this._emit("turn_stream", {
                  chatId: chat.id,
                  memberId: member.id,
                  seq: nextSeq,
                  textDelta: effectiveTextDelta,
                  thinkingDelta,
                  startedAt: Number(rt.startedAt || 0),
                  activity: rt.lastActivity || "",
                  reset: isFirstStreamFrame,
                });
              }

              const prevWl = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
              const prevWlLen = prevWl.length;
              let prevThinkCount = 0;
              let prevThinkLen = 0;
              for (let i = 0; i < prevWl.length; i++) {
                const w = prevWl[i];
                if (w && w.kind === "thinking") {
                  prevThinkCount++;
                  prevThinkLen += String(w.text || "").length;
                }
              }
              let thinkingChanged = false;
              let workLogGrew = false;
              if (Array.isArray(p?.workLog)) {
                rt.liveWorkLog = p.workLog;
                if (p.workLog.length > 0) lastCapturedWorkLog = [...p.workLog];
                let nextThinkCount = 0;
                let nextThinkLen = 0;
                for (let i = 0; i < p.workLog.length; i++) {
                  const w = p.workLog[i];
                  if (w && w.kind === "thinking") {
                    nextThinkCount++;
                    nextThinkLen += String(w.text || "").length;
                  }
                }
                thinkingChanged = nextThinkCount !== prevThinkCount || nextThinkLen !== prevThinkLen;
                workLogGrew = p.workLog.length !== prevWlLen || thinkingChanged;
              }
              if (p?.usage && typeof p.usage === "object") {
                const liveNorm = normalizeUsageSnapshot(p.usage, effectiveModel, memberContextWindowMax);
                if (liveNorm) {
                  const liveHasAnyToken =
                    liveNorm.inputTokens > 0 ||
                    liveNorm.outputTokens > 0 ||
                    liveNorm.cachedTokens > 0 ||
                    liveNorm.thinkingTokens > 0 ||
                    liveNorm.totalTokens > 0 ||
                    liveNorm.contextTokens > 0;
                  const prevContextTokens = Number(member.lastUsage?.contextTokens || 0);
                  const shouldSkipOverwrite =
                    !liveHasAnyToken || (liveNorm.contextTokens <= 0 && prevContextTokens > 0);
                  if (!shouldSkipOverwrite) {
                    rt.liveUsage = liveNorm;
                    member.lastUsage = liveNorm;
                  }
                }
              }
              let planStepsChanged = false;
              if (Array.isArray(p?.planSteps) && p.planSteps.length > 0) {
                const normSteps = normalizePlanSteps(p.planSteps);
                if (normSteps.length > 0) {
                  planStepsChanged = !planStepsEqual(rt.planSteps, normSteps);
                  rt.planSteps = normSteps;
                }
              }
              const prevPct = rt.progress?.percent ?? null;
              const prevIdx = rt.progress?.currentStepIndex ?? -1;
              const prevSource = rt.progress?.source || "";
              const prevStatus = rt.progress?.status || "";
              const prevDetail = rt.progress?.currentDetail || "";
              const nextProgress = this._refreshMemberProgress(chat, member);
              const nextPct = nextProgress?.percent ?? null;
              const meaningfulChange =
                planStepsChanged ||
                workLogGrew ||
                nextProgress?.source !== prevSource ||
                nextProgress?.status !== prevStatus ||
                nextProgress?.currentDetail !== prevDetail ||
                nextPct !== prevPct ||
                nextProgress?.currentStepIndex !== prevIdx;
              const now = Date.now();
              let completedToolCount = 0;
              if (Array.isArray(rt.liveWorkLog)) {
                for (let i = 0; i < rt.liveWorkLog.length; i++) {
                  const w = rt.liveWorkLog[i];
                  if (w && w.kind !== "thinking" && w.state === "done") completedToolCount++;
                }
              }
              this._updateCheckpointInFlightProgress(chat, member, {
                lastActivity: rt.lastActivity,
                planSteps: rt.planSteps,
                workLog: rt.liveWorkLog,
                verifyAttempts,
                conversationId: incomingConvId || member.conversationId || "",
              });
              const toolCompletedDelta = completedToolCount > lastPersistedToolDoneCount;
              const shouldPersistCheckpoint =
                planStepsChanged ||
                (toolCompletedDelta &&
                  (lastPersistedToolDoneCount === 0 || now - lastCheckpointPersistAt >= 1000)) ||
                now - lastCheckpointPersistAt >= CHECKPOINT_PROGRESS_PERSIST_MS;
              if (shouldPersistCheckpoint) {
                lastCheckpointPersistAt = now;
                lastPersistedToolDoneCount = Math.max(lastPersistedToolDoneCount, completedToolCount);
                // Coalesced non-blocking checkpoint write avoids blocking the event loop on every tool step
                this._persistChat(chat, { urgent: false, debounceMs: 120 });
              }
              if (
                approvalChanged ||
                planStepsChanged ||
                thinkingChanged ||
                now - lastProgressEmit >= 400 ||
                (meaningfulChange && now - lastProgressEmit >= 150)
              ) {
                lastProgressEmit = now;
                const workLogPatch = computeWorkLogPatch(prevEmittedWorkLog, rt.liveWorkLog);
                prevEmittedWorkLog = Array.isArray(rt.liveWorkLog)
                  ? rt.liveWorkLog.map((w) => (w && typeof w === "object" ? { ...w } : w))
                  : [];
                this._emit("member_progress", {
                  chatId: chat.id,
                  memberId: member.id,
                  busy: true,
                  status: member.status,
                  ...(rt.waitingForApproval !== undefined ? { waitingForApproval: Boolean(rt.waitingForApproval) } : {}),
                  lastActivity: rt.lastActivity || "",
                  progress: nextProgress,
                  workLog: rt.liveWorkLog,
                  ...(workLogPatch && workLogPatch.mode !== "noop" ? { workLogPatch } : {}),
                  planSteps: rt.planSteps,
                  usage: rt.liveUsage || member.lastUsage || null,
                  updatedAt: now,
                });
              }
            };

            rt.preparingTurn = false;
            rt.waitingForApproval = false;
            rt.lastProgressAt = Date.now();
            const effectiveAddDirs = this.getEffectiveAddDirs(chat, member, effectiveCwd);
            const permHook = buildMemberTurnPermissionHook({
              manager: this, chat, member, rt, effectiveCwd, effectiveAddDirs, writableAddDirs: this.getWritableAddDirs(chat, member, effectiveCwd), effectivePermissionMode,
              isActiveTurn: () => !this._stopping && !this._stopped && !rt.aborted && this._drainTokens.get(key) === drainToken && !isZombieRecoveredTurn(rt, currentTurnSeq),
            });
            let result;
            if (isExternalProvider) {
              const abortCtrl = new AbortController();
              this._providerAborts.set(key, abortCtrl);
              try {
                const providerRuntime = this._resolveProviderRuntimeOverrides(memberProvider);
                const memberEnv = this._buildMemberEnv(chat, member);
                if (memberProvider === "codex" && providerRuntime.codexHome) memberEnv.CODEX_HOME = providerRuntime.codexHome;
                const canonicalBin = resolveCanonicalProviderBin(memberProvider, { bin: providerRuntime.bin, env: memberEnv });
                rt.preparingTurn = false;
                const adapterRes = await this.providerRegistry.run({
                  provider: memberProvider, prompt: fullPrompt, cwd: effectiveCwd, addDirs: effectiveAddDirs,
                  model: effectiveModel, effort: effectiveEffort, permissionMode: effectivePermissionMode, permissionProfile: resolveMemberPermissionProfile(member),
                  resumeId: String(member.conversationId || "").trim(), contextWindowMax: memberContextWindowMax,
                  ...(canonicalBin ? { bin: canonicalBin } : {}), env: memberEnv,
                  sessionPoolManager: this.sessionPoolManager || undefined, signal: abortCtrl.signal,
                  timeoutMs: this._config.turnTimeoutMs, idleTimeoutMs: this._config.idleTimeoutMs,
                  onProgress: handleTurnProgress, interactivePermission: permHook.interactivePermission,
                  ...(permHook.onPermissionRequest ? { onPermissionRequest: permHook.onPermissionRequest } : {}),
                });
                if (adapterRes?.hitType) turnTelemetry.hitType = adapterRes.hitType;
                if (adapterRes?.acquireMs !== undefined && adapterRes?.acquireMs !== null) {
                  turnTelemetry.acquireMs = Number(adapterRes.acquireMs);
                }
                result = {
                  conversation_id: String(adapterRes?.conversationId || adapterRes?.conversation_id || member.conversationId || ""),
                  response: String(adapterRes?.response ?? adapterRes?.text ?? ""),
                  workLog: Array.isArray(adapterRes?.workLog) ? adapterRes.workLog : [],
                  planSteps: Array.isArray(adapterRes?.planSteps) ? adapterRes.planSteps : [],
                  pendingAskUserQuestions: Array.isArray(adapterRes?.pendingAskUserQuestions)
                    ? adapterRes.pendingAskUserQuestions
                    : [],
                  usage: adapterRes?.usage || null,
                };
              } finally {
                if (this._providerAborts.get(key) === abortCtrl) {
                  this._providerAborts.delete(key);
                }
              }
            } else {
              rt.preparingTurn = false;
              result = await session.sendTurn(fullPrompt, this._config.turnTimeoutMs, {
                idleTimeoutMs: this._config.idleTimeoutMs,
                onConversationId: (convId) => { this._recordMemberConversationId(chat, member, convId, session); },
                onProgress: handleTurnProgress,
                ...(permHook.onPermissionRequest ? { onPermissionRequest: permHook.onPermissionRequest } : {}),
              });
              lateTurnConvId = String(result?.conversation_id || "").trim();
            }
            rt.waitingForApproval = false;

            if (this._stopping || this._stopped) {
              rt.busy = false;
              rt.inTurn = false;
              job.resolve({ interruptedForRestart: true });
              break;
            }
            if (this._drainTokens.get(key) !== drainToken || isZombieRecoveredTurn(rt, currentTurnSeq)) {
              job.resolve({ aborted: true, ...(!this._isChatLive(chat) ? { deleted: true } : !chat.members?.some((m) => m?.id === member.id) ? { removed: true } : { zombieRecovered: true }) });
              break;
            }

            if (rt.aborted) {
              rt.busy = false;
              rt.inTurn = false;
              job.resolve({ aborted: true });
              break;
            }

            if (!this._isChatLive(chat) || !chat.members?.some((m) => m?.id === member.id)) {
              rt.busy = false;
              rt.inTurn = false;
              rt.startedAt = 0;
              rt.lastProgressAt = 0;
              rt.lastActivity = "";
              rt.liveWorkLog = [];
              rt.activeBatchId = null;
              rt.activeTaskId = "";
              job.resolve({ aborted: true, ...(this._isChatLive(chat) ? { removed: true } : { deleted: true }) });
              break;
            }

            this._primed.add(key);
            if (result?.conversation_id) member.conversationId = String(result.conversation_id);
            else if (session?.conversationId) member.conversationId = String(session.conversationId);
            if (member.conversationId) {
              this._injectedCapabilityPackConvIds.set(key, String(member.conversationId).trim());
            }
            turnSessionReusable = true;
            resumeFallbackPrompt = "";

            const turnUsage = result?.usage
              ? normalizeUsageSnapshot(result.usage, effectiveModel, memberContextWindowMax)
              : rt.liveUsage
                ? { ...rt.liveUsage }
                : null;
            if (turnUsage) {
              member.lastUsage = turnUsage;
              member.cumulativeUsage = accumulateMemberUsage(member.cumulativeUsage, turnUsage, memberContextWindowMax);
              rt.liveUsage = turnUsage;
            }

            let rawResponse = String(result?.response ?? result?.text ?? "").trim();
            const turnWorkLog = Array.isArray(result?.workLog) ? result.workLog : [];
            const nativePendingQuestions = Array.isArray(result?.pendingAskUserQuestions)
              ? result.pendingAskUserQuestions.filter(
                  (item) => item && item.answered !== true && (item.payload || item.questions || item.question),
                )
              : [];
            if (turnWorkLog.length > 0) lastCapturedWorkLog = turnWorkLog;
            if (Array.isArray(result?.planSteps) && result.planSteps.length > 0) {
              const normSteps = normalizePlanSteps(result.planSteps);
              if (normSteps.length > 0) rt.planSteps = normSteps;
            }

            if (!rawResponse && nativePendingQuestions.length > 0) {
              const latestNative = nativePendingQuestions[nativePendingQuestions.length - 1];
              const previewPrompt = normalizeAskUserQuestionPayload(latestNative.payload || latestNative, {
                chatId: chat.id,
                memberId: member.id,
                memberLabel: member.label,
                memberRole: member.role,
                source: "native_tool",
              });
              rawResponse = previewPrompt
                ? `需要你确认以下问题：${summarizeAskUserQuestion(previewPrompt)}`
                : "需要你确认下方询问后继续推进。";
            }

            if (!rawResponse) {
              turnSessionReusable = false;
              // Desynced/timed-out CLI print turn: close local session so next turn cleanly --resumes server state
              if (session && this._sessions.get(key) === session) {
                this._sessions.delete(key);
                this._closeOrReleaseSession(session, {
                  conversationId: member.conversationId,
                  reusable: false,
                  immediate: true,
                });
              }
              const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
              const meta = result?._meta || {};
              const diagParts = [
                `耗时 ${elapsedSec}s`,
                turnWorkLog.length ? `已执行 ${turnWorkLog.length} 步` : "",
                meta.status ? `status=${meta.status}` : "",
                meta.stopReason ? `reason=${meta.stopReason}` : "",
                member.conversationId ? `conv=${member.conversationId.slice(0, 8)}` : "",
              ].filter(Boolean);
              const emptyErr = new Error(
                `${member.label} 返回空内容（${diagParts.join("，")}；可能是 agy 提前结束本轮等待或上游中断，对话上下文仍保留，可直接 @${member.label} 让其汇报进度或继续）${meta.stderrTail ? `\nstderr: ${meta.stderrTail}` : ""}`,
              );
              emptyErr.workLog = turnWorkLog;
              emptyErr.planSteps = Array.isArray(rt.planSteps) ? [...rt.planSteps] : [];
              emptyErr.emptyResponse = true;
              throw emptyErr;
            }

            const { cleanText, actions: rawActions, parseErrors } = extractGroupActionsFromText(rawResponse);
            const {
              nextSteps: actionNextSteps,
              remainingActions: actions,
              hasSuggestionAction,
            } = extractNextStepsFromActions(rawActions);
            const hasAskUserQuestionInTurn =
              actions.some((a) => ASK_USER_QUESTION_ACTION_TYPES.has(String(a?.type || "").trim())) ||
              nativePendingQuestions.length > 0;
            const checkCleanText =
              hasAskUserQuestionInTurn && parseErrors.length === 0
                ? cleanText
                  ? `${cleanText}\n等待用户确认`
                  : "等待用户确认"
                : cleanText;
            const preTerminalProgress = this._computeMemberProgress(chat, member, {
              busy: true,
              inTurn: true,
              workLog: turnWorkLog,
              planSteps: rt.planSteps,
              prevProgress: rt.progress,
            });

            // Stage 1 (Pre-publish) Completion Verification
            rt.verification = createVerificationState({
              status: "checking",
              attempts: verifyAttempts,
              maxAttempts: maxVerifyAttempts,
              summary: "正在执行完工自检...",
              checkedAt: Date.now(),
            });
            const pluginActionTypes = collectPluginGroupActionTypes(this.pluginHost);
            const knownActionTypes = new Set([...CORE_GROUP_ACTION_TYPES, ...pluginActionTypes]);
            const busyBeforeActions = this._collectBusyOrQueuedMemberIds(chat);
            const preCheck = inspectTurnCompletion({
              member,
              mode: job.modeOverride || member.mode || "",
              permissionMode: effectivePermissionMode,
              chatPermissionMode: chat?.permissionMode || "",
              ownerText: ownerEntry?.text,
              turnResult: result,
              progress: preTerminalProgress,
              parsedActions: rawActions,
              actionResults: [],
              parseErrors,
              abortedByUser: false,
              chatMembers: chat.members,
              busyMemberIds: busyBeforeActions,
              cleanText: checkCleanText,
              rawResponse,
              knownActionTypes,
              pluginActionTypes,
            });

            if (!preCheck.ok && preCheck.retryable && verifyAttempts < maxVerifyAttempts) {
              verifyAttempts += 1;
              rt.verification = createVerificationState({
                status: "retrying",
                attempts: verifyAttempts,
                maxAttempts: maxVerifyAttempts,
                summary: `${preCheck.summary}，正在自动续跑 ${verifyAttempts}/${maxVerifyAttempts}`,
                issues: preCheck.issues,
                checkedAt: Date.now(),
              });
              rt.lastActivity = `完工自检续跑 (${verifyAttempts}/${maxVerifyAttempts})：${preCheck.issues[0] || "补全结果"}`;
              rt.lastProgressAt = Date.now();
              this._updateCheckpointInFlightProgress(chat, member, {
                lastActivity: rt.lastActivity,
                planSteps: rt.planSteps,
                workLog: turnWorkLog,
                verifyAttempts,
                conversationId: member.conversationId || "",
              });
              this._persistChat(chat);
              ensureTurnRunningState(member, rt, { preparingTurn: true });
              this._refreshMemberProgress(chat, member);
              this._emitMemberProgressDelta(chat, member);
              this._emitChatBusyMetaDelta(chat);
              this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
              repairPrompt = preCheck.repairPrompt;
              continue;
            }

            const elapsedMs = Date.now() - startedAt;
            const doneProgress = this._computeMemberProgress(chat, member, {
              busy: false,
              inTurn: false,
              workLog: turnWorkLog,
              planSteps: rt.planSteps,
              prevProgress: rt.progress,
              terminalState: preCheck.ok ? "done" : "error",
              detail: preCheck.ok ? "已完成本轮任务" : preCheck.summary,
            });

            rt.busy = false;
            rt.inTurn = false;
            rt.finalizingTurn = true;
            rt.startedAt = 0;
            rt.lastProgressAt = 0;
            rt.lastActivity = "";
            rt.liveWorkLog = [];
            rt.liveStreamingText = "";
            rt.liveThinkingText = "";
            rt.liveStreamSeq = 0;
            rt.activeBatchId = null;
            rt.activeTaskId = "";
            rt.progress = doneProgress;
            member.status = preCheck.ok ? "idle" : "error";

            const hasAutomation = actions.some((a) => String(a?.type || "").trim() === "create_automation");
            const isFailurePlaceholder = Boolean(preCheck.missedAutomation || !preCheck.ok);
            let replyText = preCheck.missedAutomation
              ? "定时任务未保存到 App。本轮回复缺少 create_automation 动作。"
              : cleanText ||
                (actions.length > 0
                  ? `已执行 ${actions.length} 项协作动作。`
                  : hasSuggestionAction
                    ? "已生成下一步建议。"
                    : rawResponse);
            if (
              !hasAutomation &&
              turnWorkLog.some((w) => w.kind === "tool" && w.toolName === "schedule" && w.state === "done")
            ) {
              replyText += "\n\n本轮调用的会话计时器不会保存到 App 的「定时任务」。";
            }

            const resolvedNextSteps = resolveMessageNextSteps({
              explicitNextSteps: actionNextSteps,
              text: isFailurePlaceholder ? "" : cleanText || replyText,
            });

            // Record message BEFORE executing handoffs so target roles see this message in their delta.
            // Defer disk write until turn completion settles actions + checkpoint + resource sync (collapses 5-7 writes into 1).
            const resolvedCheckpointId = turnCheckpointId || turnCheckpointRef.id || "";
            const msgEntry = this._appendTimeline(
              chat,
              {
                kind: "member",
                sender: {
                  memberId: member.id,
                  role: member.role,
                  label: member.label,
                  roleTag: member.roleTag,
                  ...(member.specialty ? { specialty: member.specialty } : {}),
                },
                text: hasAutomation ? "正在向 App 提交定时任务。" : replyText,
                actions: [],
                ...(resolvedNextSteps.length > 0 ? { nextSteps: resolvedNextSteps } : {}),
                workLog: turnWorkLog,
                ...(turnUsage ? { usage: turnUsage } : {}),
                ...(resolvedCheckpointId ? { checkpointId: resolvedCheckpointId } : {}),
                ...(job.replyToForAnswer ? { replyTo: job.replyToForAnswer } : {}),
                meta: {
                  elapsedMs,
                  model: effectiveModel,
                  provider: memberProvider,
                  tier: tierInfo.tier,
                  ...(turnUsage ? { usage: turnUsage } : {}),
                  ...(resolvedCheckpointId ? { checkpointId: resolvedCheckpointId } : {}),
                  diffStats: summarizeWorkLogDiffStats(turnWorkLog),
                },
              },
              { incrementUnread: true, persist: false },
            );
            turnCheckpointRef.msgEntry = msgEntry;
            member.lastSeenMsgId = msgEntry.id;

            const actionResults = [];
            const turnCtx = {
              handoffTargets: carriedHandoffTargets,
              allocatedBatches: carriedAllocatedBatches,
              askedUserQuestion: false,
              ownerEntry,
              mode: job.modeOverride || member.mode,
              deferredDispatches: carriedDeferred,
              pendingLookupContinuations: [],
            };
            if (actions.length > 0) {
              for (const act of actions) {
                const resAct = await this._executeGroupAction(chat, member, act, msgEntry, turnCtx);
                if (resAct.deduplicated && resAct.taskId && actionResults.some((r) => r.taskId === resAct.taskId)) continue;
                actionResults.push(resAct);
              }
              msgEntry.actions = actionResults;
              const msgUpdatePatch = { actions: actionResults };
              if (hasAutomation) {
                const tasks = actionResults.filter((r) => r.type === "create_automation");
                const receipts = tasks.map((task) => `${task.label}：${task.summary}`);
                // Model prose precedes the write and may claim success even for a failed task.
                const allOk = tasks.every((task) => task.ok);
                if (cleanText && allOk) receipts.unshift(cleanText);
                msgEntry.text = receipts.join("\n\n");
                msgUpdatePatch.text = msgEntry.text;
                if (!allOk && actionNextSteps.length === 0) {
                  delete msgEntry.nextSteps;
                  msgUpdatePatch.nextSteps = [];
                }
              }
              this._emit("message_updated", {
                chatId: chat.id,
                messageId: msgEntry.id,
                patch: msgUpdatePatch,
                updatedAt: chat.updatedAt,
                notifyUnfocused: true,
              });
              this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
              if (turnCtx.pendingLookupContinuations.length > 0) {
                const pending = turnCtx.pendingLookupContinuations.splice(0);
                const combinedPrompt =
                  pending.length === 1
                    ? pending[0].prompt
                    : pending.map((item) => item.prompt).join("\n\n");
                const uniqueLabels = [...new Set(pending.map((item) => item.fromLabel).filter(Boolean))];
                const combinedFromLabel =
                  uniqueLabels.length === 1 ? uniqueLabels[0] : "跨对话/记忆查阅结果";
                void this._enqueueMemberTurn(chat.id, member.id, {
                  triggerPrompt: combinedPrompt,
                  fromLabel: combinedFromLabel,
                  ownerEntryId: msgEntry.id,
                  isAutoHandoff: true,
                  skipIncrementalMemoryRecall: true,
                  interrupt: false,
                }).catch((err) => {
                  this.logger.error?.(
                    `[collab] lookup/memory continuation failed for ${member.label}: ${err.message}`,
                  );
                });
              }
            }

            // Auto-promote unanswered native `ask_question` tool calls when turn did not already emit an ask_user_question action
            const askedViaGroupAction =
              Boolean(turnCtx.askedUserQuestion) ||
              actionResults.some((r) => r && r.ok && ASK_USER_QUESTION_ACTION_TYPES.has(r.type));
            if (!askedViaGroupAction && nativePendingQuestions.length > 0) {
              const latestNative = nativePendingQuestions[nativePendingQuestions.length - 1];
              const nativePayload = latestNative.payload || latestNative;
              try {
                const promoted = this.createUserQuestion(chat.id, nativePayload, {
                  memberId: member.id,
                  memberLabel: member.label,
                  memberRole: member.role,
                  source: "native_tool",
                  persist: false,
                });
                actionResults.push({
                  type: "ask_user_question",
                  ok: true,
                  source: "native_tool",
                  label: `已向用户发起询问（${promoted.question.questions.length} 题）`,
                  summary: summarizeAskUserQuestion(promoted.question),
                  questionId: promoted.question.id,
                  questionCount: promoted.question.questions.length,
                });
                msgEntry.actions = actionResults;
                this._emit("message_updated", {
                  chatId: chat.id,
                  messageId: msgEntry.id,
                  patch: { actions: actionResults },
                  updatedAt: chat.updatedAt,
                  notifyUnfocused: true,
                });
                this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
              } catch (promoteErr) {
                this.logger.warn?.(
                  `[collab] promote native ask_question failed (${chat.id}/${member.label}): ${promoteErr.message}`,
                );
              }
            }

            // Stage 2 (Post-action) Completion Verification
            const busyAfterActions = this._collectBusyOrQueuedMemberIds(chat);
            for (const d of turnCtx.deferredDispatches || []) {
              if (d?.member?.id) busyAfterActions.add(d.member.id);
            }
            const finalCheck =
              actions.length > 0 || !preCheck.ok
                ? inspectTurnCompletion({
                    member,
                    mode: job.modeOverride || member.mode || "",
                    permissionMode: effectivePermissionMode,
                    chatPermissionMode: chat?.permissionMode || "",
                    ownerText: ownerEntry?.text,
                    turnResult: result,
                    progress: preTerminalProgress,
                    parsedActions: rawActions,
                    actionResults,
                    parseErrors,
                    abortedByUser: false,
                    chatMembers: chat.members,
                    busyMemberIds: busyAfterActions,
                    cleanText: checkCleanText,
                    rawResponse,
                    knownActionTypes,
                    pluginActionTypes,
                  })
                : preCheck;

            if (!finalCheck.ok && finalCheck.retryable && verifyAttempts < maxVerifyAttempts) {
              verifyAttempts += 1;
              ensureTurnRunningState(member, rt, { preparingTurn: true });
              rt.startedAt = startedAt;
              rt.activeBatchId = job.batchId || null;
              rt.activeTaskId = job.batchTaskId || "";
              rt.verification = createVerificationState({
                status: "retrying",
                attempts: verifyAttempts,
                maxAttempts: maxVerifyAttempts,
                summary: `${finalCheck.summary}，正在自动续跑 ${verifyAttempts}/${maxVerifyAttempts}`,
                issues: finalCheck.issues,
                checkedAt: Date.now(),
              });
              rt.lastActivity = `完工自检续跑 (${verifyAttempts}/${maxVerifyAttempts})：${finalCheck.issues[0] || "补救协作动作"}`;
              this._updateCheckpointInFlightProgress(chat, member, {
                lastActivity: rt.lastActivity,
                planSteps: rt.planSteps,
                workLog: turnWorkLog,
                verifyAttempts,
                conversationId: member.conversationId || "",
              });
              this._persistChat(chat);
              this._refreshMemberProgress(chat, member);
              this._emitMemberProgressDelta(chat, member);
              this._emitChatBusyMetaDelta(chat);
              this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
              repairPrompt = finalCheck.repairPrompt;
              continue;
            }

            this._flushDeferredModeratorDispatches(chat, member, turnCtx);
            this._clearCheckpointInFlight(chat, member.id);

            let needsPostTurnEmit = false;
            let resourcesChanged = false;
            let mrRoundChanged = false;
            if (finalCheck.ok) {
              rt.verification = createVerificationState({
                status: "passed",
                attempts: verifyAttempts,
                maxAttempts: maxVerifyAttempts,
                summary: finalCheck.summary,
                issues: [],
                checkedAt: Date.now(),
              });
              needsPostTurnEmit = true;
            } else {
              const failSummary =
                verifyAttempts > 0
                  ? `连续 ${verifyAttempts} 次未闭环${member.role !== "moderator" ? "，已升级主管理" : ""}`
                  : "完工自检未通过";
              rt.verification = createVerificationState({
                status: "failed",
                attempts: verifyAttempts,
                maxAttempts: maxVerifyAttempts,
                summary: verifyAttempts > 0 ? failSummary : `${failSummary}：${finalCheck.summary}`,
                issues: finalCheck.issues,
                checkedAt: Date.now(),
              });
              member.status = "error";
              this._appendTimeline(
                chat,
                {
                  kind: "system",
                  sender: { memberId: "system", role: "system", label: "完工自检", roleTag: "" },
                  text: `「@${member.label}」${failSummary}：${finalCheck.issues.join("；")}`,
                  level: "warn",
                  meta: {
                    eventType: "turn_verification_failed",
                    memberId: member.id,
                    memberLabel: member.label,
                    attempts: verifyAttempts,
                    issues: finalCheck.issues,
                  },
                },
                { persist: false },
              );
            }

            if (this.deps.resourceManager?.syncChatResources) {
              try {
                const syncRes = this.deps.resourceManager.syncChatResources(chat, {
                  fallbackCwd: this.getEffectiveCwd(chat, member),
                });
                if (syncRes?.changed) {
                  resourcesChanged = true;
                  needsPostTurnEmit = true;
                }
                // Once ResourceManager has extracted full test logs into state/resources/,
                // prune bulky fullOutput strings from persisted timeline workLog (UI only renders outputPreview).
                pruneWorkLogFullOutputInPlace(msgEntry.workLog);
              } catch (syncErr) {
                this.logger.warn?.(`[collab] syncChatResources failed (${chat.id}): ${syncErr.message}`);
              }
            }

            // Track substantive MR fix round completion when triggered by MR feedback
            if (job.mrContext?.mrMemberId && !job.mrContext?.skipRoundIncrement) {
              const mrMember = chat.members.find((m) => m.id === job.mrContext.mrMemberId);
              if (mrMember?.mr && ACTIVE_MR_STATUSES.has(mrMember.status)) {
                const didHandoffMr = actions.some((a) => a.type === "handoff" || a.type === "mr_control");
                if (didHandoffMr) {
                  mrMember.mr.round = Math.max(mrMember.mr.round || 0, Number(job.mrContext.candidateRound || 1));
                  if (job.mrContext.candidateDeepAudit) mrMember.mr.deepAuditMode = true;
                  mrRoundChanged = true;
                  needsPostTurnEmit = true;
                }
              }
            }

            // Single consolidated durable write for the completed turn (message + actions + cleared checkpoint + synced resources + pruned fullOutput)
            this._persistChat(chat, { urgent: true });
            this._emitTerminalMemberProgress(chat, member, rt, doneProgress);
            const postTurnExtra = {};
            if (resourcesChanged) {
              postTurnExtra.resources = Array.isArray(chat.resources) ? chat.resources : [];
              if (this.deps.resourceManager?.computeResourceSummary) {
                postTurnExtra.resourceSummary = this.deps.resourceManager.computeResourceSummary(chat);
              }
            }
            this._emitChatBusyMetaDelta(chat, postTurnExtra);
            if (needsPostTurnEmit) {
              this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
            }

            // If a dev member finished without explicit mr_merged action, check if its workLog ran an MR/PR merge command
            if (member.role === "dev" && !actions.some((a) => a.type === "mr_merged")) {
              const ranMergeCmd = turnWorkLog.some(
                (w) =>
                  w.kind === "command" &&
                  /\b(?:mr|pr)\s+merge\b/i.test(String(w.detail || w.label || "")),
              );
              if (ranMergeCmd) {
                const activeMr = chat.members.find(
                  (m) => m.role === "mr_review" && m.engine === "mr_gateway" && ACTIVE_MR_STATUSES.has(m.status),
                );
                if (activeMr) {
                  void this._verifyAndFinalizeMrMerged(chat, activeMr, member.label).catch(() => {});
                }
              }
            }

            const hasDeferredReflowAction =
              finalCheck.ok && actionResults.some((r) => isAutoReflowSuppressAction(r));
            const handedOffToWorker =
              finalCheck.ok &&
              actionResults.some((r) => {
                if (!r || r.ok !== true) return false;
                const actType = String(r.type || "").trim();
                if (actType === "allocate_roles") return true;
                if (actType === "invite_role" && r.enqueued !== true) return false;
                if ((actType === "handoff" || actType === "invite_role") && r.role !== "moderator" && r.memberId) {
                  const targetMember = (chat.members || []).find((m) => m.id === r.memberId);
                  return Boolean(targetMember && targetMember.engine === "agy");
                }
                return false;
              });

            let batchStillActive = false;
            if (job.batchId && job.batchTaskId) {
              this._settleBatchTask(
                chat,
                job.batchId,
                job.batchTaskId,
                finalCheck.ok ? "done" : "error",
                msgEntry.text,
                {
                  tier: tierInfo.tier,
                  deferredReflow: hasDeferredReflowAction,
                  handedOffToWorker,
                },
              );
              batchStillActive = this._activeBatches.has(job.batchId);
            }

            if (!finalCheck.ok && member.role !== "moderator" && (!job.batchId || batchStillActive)) {
              this._escalateVerificationFailureToModerator(chat, member, {
                verification: rt.verification,
                issues: finalCheck.issues,
                job,
              });
            }

            if (member.role === "moderator") {
              this._handleModeratorTurnEndForAutoReflow(chat, member, {
                turnSeq: rt.turnSeq,
                ok: finalCheck.ok,
                handedOffToWorker,
                hasDeferredReflowAction,
                explicitWaitAction: isWaitOrModeratorHandoffAction(actionResults),
                msgEntryId: msgEntry.id,
              });
            } else if (finalCheck.ok && !job.batchId && member.engine === "agy") {
              this._maybeAutoReflowWorkerToModerator(chat, member, {
                job,
                actionResults,
                hasDeferredReflowAction,
              });
            }

            let autoCompacted = null;
            if (finalCheck.ok && turnUsage) {
              const autoCheck = this._shouldAutoCompactAfterTurn(chat, member, turnUsage);
              if (autoCheck.shouldCompact) {
                try {
                  autoCompacted = await this.compactMemberContext(chat.id, {
                    memberId: member.id,
                    mode: "auto",
                    reason: autoCheck.reason,
                    triggerUsage: turnUsage,
                    _fromDrainLoop: true,
                  });
                } catch (compactErr) {
                  this.logger.warn?.(
                    `[collab] auto-compact failed (${chat.id}/${member.label}): ${compactErr.message}`,
                  );
                }
              }
            }

            recordTurnTelemetry({ failed: !finalCheck.ok });
            this._recordTurnOutcome({
              chat,
              member,
              turnId: String(msgEntry.id || rt.turnSeq),
              provider: normalizeProviderId(member.provider),
              model: effectiveModel,
              usage: turnUsage,
              compacted: Boolean(autoCompacted),
              durationMs: elapsedMs,
              status: finalCheck.ok ? "completed" : "failed",
            });
            job.resolve({
              entry: msgEntry,
              chat: this._formatChatForApi(chat),
              verification: rt.verification,
              ...(autoCompacted ? { autoCompacted: true, compactResult: autoCompacted } : {}),
            });
            break;
          } catch (err) {
            rt.waitingForApproval = false;
            cancelMemberPendingApprovals(this.permissionGuard, chat.id, member.id, err?.message || "执行中断");
            if (this._stopping || this._stopped) {
              rt.busy = false;
              rt.inTurn = false;
              job.resolve({ interruptedForRestart: true });
              break;
            }
            if (this._drainTokens.get(key) !== drainToken || isZombieRecoveredTurn(rt, currentTurnSeq)) {
              if (err?.conversationId) lateTurnConvId = String(err.conversationId).trim() || lateTurnConvId;
              if (activeSession && this._sessions.get(key) === activeSession) {
                this._sessions.delete(key);
              }
              job.resolve({ aborted: true, ...(!this._isChatLive(chat) ? { deleted: true } : !chat.members?.some((m) => m?.id === member.id) ? { removed: true } : { zombieRecovered: true }) });
              break;
            }
            const errConvId = String(err?.conversationId || activeSession?.conversationId || "").trim();
            if (errConvId) {
              this._recordMemberConversationId(chat, member, errConvId, activeSession);
            }
            // Roll back packs on cold failure (no convId) and roll back injectedMemoryIds + chat.injectedMemories
            // on ANY pre-first-token failure (cold w/ or w/o persisted convId, or warm incremental) so retries re-inject cleanly.
            const isColdUnprimedFail = !String(member.conversationId || "").trim() && !this._primed.has(key);
            const isPreTokenMemFail = memIdsUpdatedInTurn && !turnTelemetry.firstTokenAt;
            if (isColdUnprimedFail && packsUpdatedInTurn) this._restoreMemberInjectedCapabilityPacks(key, member, packsBeforeTurn);
            if (isPreTokenMemFail || (isColdUnprimedFail && memIdsUpdatedInTurn)) {
              this._restoreMemberInjectedMemoryIds(key, member, memIdsBeforeTurn);
              if (memLogUpdatedInTurn) {
                chat.injectedMemories = Array.isArray(injectedMemoriesBeforeTurn) ? injectedMemoriesBeforeTurn.map((m) => ({ ...m })) : [];
                if (this._isChatLive(chat)) this._emitChatMetaDelta(chat, { injectedMemories: chat.injectedMemories }, chat.updatedAt);
              }
              if (this._isChatLive(chat)) this._emitChatUpdated(chat, { persist: true, deltaCovered: true });
            }
            const capturedWorkLog =
              Array.isArray(err?.workLog) && err.workLog.length
                ? err.workLog
                : Array.isArray(rt.liveWorkLog) && rt.liveWorkLog.length
                  ? [...rt.liveWorkLog]
                  : lastCapturedWorkLog.length
                    ? [...lastCapturedWorkLog]
                    : [];
            if (capturedWorkLog.length > 0) lastCapturedWorkLog = capturedWorkLog;
            const capturedPlanSteps =
              Array.isArray(err?.planSteps) && err.planSteps.length > 0
                ? normalizePlanSteps(err.planSteps)
                : Array.isArray(rt.planSteps)
                  ? [...rt.planSteps]
                  : [];
            if (capturedPlanSteps.length > 0) rt.planSteps = capturedPlanSteps;
            const isAbortedErr = Boolean(err?.aborted || err?.code === "TURN_ABORTED");

            if (!this._isChatLive(chat) || !chat.members?.some((m) => m?.id === member.id)) {
              rt.busy = false;
              rt.inTurn = false;
              rt.startedAt = 0;
              rt.lastProgressAt = 0;
              rt.lastActivity = "";
              rt.liveWorkLog = [];
              rt.activeBatchId = null;
              rt.activeTaskId = "";
              job.resolve({ aborted: true, ...(this._isChatLive(chat) ? { removed: true } : { deleted: true }) });
              break;
            }

            if (this._drainTokens.get(key) !== drainToken || isZombieRecoveredTurn(rt, currentTurnSeq)) {
              if (err?.conversationId) lateTurnConvId = String(err.conversationId).trim() || lateTurnConvId;
              if (activeSession && this._sessions.get(key) === activeSession) {
                this._sessions.delete(key);
              }
              job.resolve({ aborted: true, ...(!this._isChatLive(chat) ? { deleted: true } : !chat.members?.some((m) => m?.id === member.id) ? { removed: true } : { zombieRecovered: true }) });
              break;
            }

            if (isAbortedErr) {
              if (member.role === "moderator") this._autoReflowState.finishModeratorTurn(chat.id, rt.turnSeq);
              const terminalProgress = this._computeMemberProgress(chat, member, {
                busy: false,
                inTurn: false,
                workLog: capturedWorkLog,
                planSteps: rt.planSteps,
                prevProgress: rt.progress,
                terminalState: "aborted",
                detail: err?.message || "手动中止",
              });
              rt.busy = false;
              rt.inTurn = false;
              rt.startedAt = 0;
              rt.lastProgressAt = 0;
              rt.lastActivity = "";
              rt.liveWorkLog = [];
              rt.liveStreamingText = "";
              rt.liveThinkingText = "";
              rt.liveStreamSeq = 0;
              rt.activeBatchId = null;
              rt.activeTaskId = "";
              rt.progress = terminalProgress;
              rt.verification = createVerificationState({
                status: "idle",
                attempts: verifyAttempts,
                maxAttempts: maxVerifyAttempts,
                summary: "已由人工中止，跳过自检",
                issues: [],
                checkedAt: Date.now(),
              });
              member.status = "idle";
              this._clearCheckpointInFlight(chat, member.id);
              this._emitTerminalMemberProgress(chat, member, rt, terminalProgress);
              this._emitChatBusyMetaDelta(chat);
              this._appendTimeline(chat, {
                kind: "system",
                sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
                text: `${member.label} 本轮已中止：${err.message || "手动中止"}`,
                level: "warn",
              });
              if (job.batchId && job.batchTaskId) {
                this._settleBatchTask(chat, job.batchId, job.batchTaskId, "aborted", err.message || "手动中止");
              }
              this._recordTurnOutcome({
                chat,
                member,
                turnId: String(rt.turnSeq),
                provider: normalizeProviderId(member.provider),
                model: this.getEffectiveModel(member, chat),
                usage: rt.liveUsage || null,
                durationMs: Date.now() - startedAt,
                status: "interrupted",
                errorMessage: err?.message || "手动中止",
              });
              job.resolve({ aborted: true, chat: this._formatChatForApi(chat) });
              break;
            }

            const s = this._sessions.get(key);
            if (s && (!s.alive || err?.timedOut || err?.streamError || err?.emptyResponse)) {
              this._sessions.delete(key);
              this._closeOrReleaseSession(s, { conversationId: member.conversationId, reusable: false, immediate: true });
            }

            // If launching a fresh session with --resume failed before completing any turn
            // and before making any progress (excluding transient upstream/network errors),
            // clear the corrupted conversationId and fall back once to a clean session with full context.
            const hadTurnProgressBeforeError = capturedWorkLog.length > 0;
            if (
              !resumeFallbackUsed &&
              !hadLiveSessionBefore &&
              attemptedResumeId &&
              !isNonRetryableError(err) &&
              !isTransientUpstreamError(err) &&
              !hadTurnProgressBeforeError &&
              Number(activeSession?.turnCount || 0) === 0
            ) {
              resumeFallbackUsed = true;
              const staleSession = this._sessions.get(key);
              if (staleSession) {
                this._sessions.delete(key);
                this._closeOrReleaseSession(staleSession, {
                  conversationId: member.conversationId,
                  reusable: false,
                  immediate: true,
                });
              }
              this._dropWarmSessionForMember(member);
              member.conversationId = "";
              this._resetMemberPromptState(key, member);
              this._updateCheckpointInFlightProgress(chat, member, {
                lastActivity: "原会话恢复失败，正在降级为新会话重试...",
                planSteps: rt.planSteps,
                workLog: capturedWorkLog,
                verifyAttempts,
                conversationId: "",
              });
              rt.lastActivity = `原会话（${attemptedResumeId.slice(0, 8)}）恢复失败，已降级为新会话重试...`;
              rt.lastProgressAt = Date.now();
              this._appendTimeline(chat, {
                kind: "system",
                sender: { memberId: "system", role: "system", label: "断点恢复", roleTag: "" },
                text: `「@${member.label}」复用会话 ${attemptedResumeId.slice(0, 8)} 恢复失败（${err?.message || "启动失败"}），已清空损坏的会话 ID 并降级为完整上下文重试一次。`,
                level: "warn",
                meta: {
                  eventType: "collab_recovery_resume_fallback",
                  memberId: member.id,
                  memberLabel: member.label,
                  failedConversationId: attemptedResumeId,
                },
              });
              if (job.isRecoveryTurn && job.recoveryItem) {
                resumeFallbackPrompt = this._buildRecoveryPrompt(chat, member, job.recoveryItem, { fallbackWithoutResume: true });
              } else {
                resumeFallbackPrompt = buildResumeFallbackPrompt(chat, job, { capturedWorkLog, buildWorkLogSummaryForCheckpoint, ...this._attachmentCtx() });
              }
              ensureTurnRunningState(member, rt, { preparingTurn: true });
              this._refreshMemberProgress(chat, member);
              this._emitMemberProgressDelta(chat, member);
              this._emitChatBusyMetaDelta(chat);
              this._emitChatUpdated(chat, { persist: true, deltaCovered: true });
              continue;
            }

            const errCheck = inspectTurnCompletion({
              member,
              error: err,
              progress: rt.progress,
              abortedByUser: false,
              chatMembers: chat.members,
            });

            if (!errCheck.ok && errCheck.retryable && verifyAttempts < maxVerifyAttempts) {
              verifyAttempts += 1;
              rt.verification = createVerificationState({
                status: "retrying",
                attempts: verifyAttempts,
                maxAttempts: maxVerifyAttempts,
                summary: `检测到执行中断，正在自动续跑 ${verifyAttempts}/${maxVerifyAttempts}`,
                issues: errCheck.issues,
                checkedAt: Date.now(),
              });
              rt.lastActivity = `异常中断自动续跑 (${verifyAttempts}/${maxVerifyAttempts})：${errCheck.issues[0] || err.message}`;
              rt.lastProgressAt = Date.now();
              this._updateCheckpointInFlightProgress(chat, member, {
                lastActivity: rt.lastActivity,
                planSteps: rt.planSteps,
                workLog: capturedWorkLog,
                verifyAttempts,
                conversationId: member.conversationId || "",
              });
              this._persistChat(chat);
              ensureTurnRunningState(member, rt, { preparingTurn: true });
              this._refreshMemberProgress(chat, member);
              this._emitMemberProgressDelta(chat, member);
              this._emitChatBusyMetaDelta(chat);
              this._emitChatUpdated(chat, { persist: false, deltaCovered: true });
              repairPrompt = errCheck.repairPrompt;
              continue;
            }

            const terminalProgress = this._computeMemberProgress(chat, member, {
              busy: false,
              inTurn: false,
              workLog: capturedWorkLog,
              planSteps: rt.planSteps,
              prevProgress: rt.progress,
              terminalState: "error",
              detail: err?.message || "执行失败",
            });
            const failedElapsedMs = Date.now() - startedAt;
            const failSummary =
              verifyAttempts > 0
                ? `连续 ${verifyAttempts} 次续跑仍失败${member.role !== "moderator" ? "，已升级主管理" : ""}`
                : errCheck.summary || "执行失败";
            rt.busy = false;
            rt.inTurn = false;
            rt.startedAt = 0;
            rt.lastProgressAt = 0;
            rt.lastActivity = "";
            rt.liveWorkLog = [];
            rt.liveStreamingText = "";
            rt.liveThinkingText = "";
            rt.liveStreamSeq = 0;
            rt.activeBatchId = null;
            rt.activeTaskId = "";
            rt.progress = terminalProgress;
            rt.verification = createVerificationState({
              status: "failed",
              attempts: verifyAttempts,
              maxAttempts: maxVerifyAttempts,
              summary: failSummary,
              issues: errCheck.issues,
              checkedAt: Date.now(),
            });
            member.status = "error";
            this._clearCheckpointInFlight(chat, member.id);
            this._emitTerminalMemberProgress(chat, member, rt, terminalProgress);
            this._emitChatBusyMetaDelta(chat);
            const retryTriggerText = String(job.originalTriggerPrompt || (job.isRetryTurn || job.isRecoveryTurn ? "" : job.triggerPrompt) || "").trim().slice(0, 4000);
            const retryAttachments = resolveJobAttachments(chat, job, { fallbackItem: job.recoveryItem, normalizeAttachments });
            const retryConvId = String(member.conversationId || errConvId || attemptedResumeId || "").trim();
            const retryPlanSteps = normalizePlanSteps(rt.planSteps);
            const retryMeta = {
              ...(retryTriggerText ? { triggerText: retryTriggerText } : {}),
              ...(retryAttachments.length ? { attachments: retryAttachments } : {}),
              senderLabel: String(job.fromLabel || "我").trim().slice(0, 80),
              ...(job.ownerEntryId ? { ownerEntryId: String(job.ownerEntryId) } : {}),
              ...(job.replyToForAnswer && typeof job.replyToForAnswer === "object" ? { replyToForAnswer: { ...job.replyToForAnswer } } : {}),
              ...(job.isAutoHandoff ? { isAutoHandoff: true } : {}),
              ...(job.isVerificationEscalation ? { isVerificationEscalation: true } : {}),
              ...(job.modeOverride ? { modeOverride: String(job.modeOverride) } : {}),
              ...(job.mrContext && typeof job.mrContext === "object" ? { mrContext: { ...job.mrContext } } : {}),
              ...(job.batchId ? { batchId: String(job.batchId) } : {}),
              ...(job.batchTaskId ? { batchTaskId: String(job.batchTaskId) } : {}),
              ...(job.batchTaskSummary ? { batchTaskSummary: normalizeCurrentTask(job.batchTaskSummary) } : {}),
              ...(retryConvId ? { conversationId: retryConvId } : {}),
              provider: normalizeProviderId(member.provider),
              ...(retryPlanSteps.length > 0 ? { planSteps: retryPlanSteps } : {}),
            };
            this._appendTimeline(
              chat,
              {
                kind: "member",
                sender: {
                  memberId: member.id,
                  role: member.role,
                  label: member.label,
                  roleTag: member.roleTag,
                  ...(member.specialty ? { specialty: member.specialty } : {}),
                },
                subtitle: "执行失败",
                text: err.message,
                ...(capturedWorkLog.length ? { workLog: capturedWorkLog } : {}),
                meta: {
                  elapsedMs: failedElapsedMs,
                  model: this.getEffectiveModel(member, chat),
                  diffStats: summarizeWorkLogDiffStats(capturedWorkLog),
                  verification: rt.verification,
                  retry: retryMeta,
                },
                level: "error",
              },
              { incrementUnread: true },
            );

            let batchStillActive = false;
            if (job.batchId && job.batchTaskId) {
              this._settleBatchTask(chat, job.batchId, job.batchTaskId, "error", err.message || "执行失败");
              batchStillActive = this._activeBatches.has(job.batchId);
            }

            if (member.role === "moderator") {
              const canRestoreBarrier = !this._stopping && !this._stopped && this._isChatLive(chat) && chat.status !== "archived";
              this._autoReflowState.finishModeratorTurn(chat.id, rt.turnSeq, { restoreBarrier: canRestoreBarrier });
            } else if (!job.batchId || batchStillActive) {
              this._pendingAutoReflows.delete(chat.id);
              this._escalateVerificationFailureToModerator(chat, member, {
                verification: rt.verification,
                issues: errCheck.issues,
                errorMessage: err.message,
                job,
              });
            }

            recordTurnTelemetry({ failed: true });
            this._recordTurnOutcome({
              chat,
              member,
              turnId: String(rt.turnSeq),
              provider: normalizeProviderId(member.provider),
              model: this.getEffectiveModel(member, chat),
              usage: rt.liveUsage || null,
              durationMs: failedElapsedMs,
              status: "failed",
              errorMessage: err?.message || "执行失败",
            });
            job.reject(err);
            break;
          } finally {
            if (this._drainTokens.get(key) === drainToken) { rt.preparingTurn = false; rt.finalizingTurn = false; }
            const memberLiveAtExit = this._agyCleaner.checkTurnExit(chat, member, activeSession, lateTurnConvId, key);
            if (activeSession && this._pooledSessionMeta.has(activeSession)) {
              const resolvedConvId = String(member.conversationId || activeSession.conversationId || "").trim();
              const canReuse = Boolean(
                turnSessionReusable &&
                  !this._stopping &&
                  !this._stopped &&
                  memberLiveAtExit &&
                  !rt.aborted &&
                  activeSession.alive &&
                  resolvedConvId,
              );
              if (this._sessions.get(key) === activeSession) {
                this._sessions.delete(key);
              }
              this._releasePooledSession(activeSession, {
                conversationId: resolvedConvId,
                reusable: canReuse,
              });
            }
          }
        }
      }
    } finally {
      if (this._drainTokens.get(key) === drainToken) {
        const exitRt = this._runtimes.get(key);
        const wasZombie = Boolean(exitRt?.zombieRecoveredAt > 0);
        if (exitRt) {
          exitRt.preparingTurn = false;
          exitRt.finalizingTurn = false;
          exitRt.zombieRecoveredAt = 0;
        }
        this._draining.delete(key);
        this._drainTokens.delete(key);
        if (!this._stopping && !this._stopped && !this.isMemberBusy(chatId, memberId)) {
          this.deps.browserWatcher?.notifyMemberTurnFinished?.(chatId, memberId);
          if ((this._queues.get(key) || []).length === 0) {
            void this.deps.lockedUseManager?.releaseLeasesByOwner?.({ chatId, memberId, reason: "agent_turn_finished" })?.catch?.(() => {});
          }
          const finishedChat = this._getRawChat(chatId);
          const finishedMember = finishedChat?.members?.find((m) => m.id === memberId);
          if (!wasZombie && finishedChat && finishedMember?.role === "moderator" && (this._queues.get(key) || []).length === 0) {
            this._flushPendingAutoReflow(finishedChat);
          }
        }
      }
    }
  }

  // MARK: - Browser Watch Integration

  isMemberBusy(chatId, memberId) {
    const cid = String(chatId || "").trim();
    const mid = String(memberId || "").trim();
    if (!cid || !mid) return false;
    const rt = this._runtimes.get(this._runtimeKey(cid, mid));
    return Boolean(rt?.busy || rt?.inTurn);
  }

  async handleBrowserWatchTriggered(watch, matchInfo = {}) {
    if (this._stopping || this._stopped) return false;
    const chatId = String(watch?.chatId || "").trim();
    if (!chatId) return false;
    const chat = this._getRawChat(chatId);
    if (!chat || !this._isChatLive(chat) || chat.status === "archived") return false;

    const targetMemberId = String(watch?.memberId || "").trim();
    const member = targetMemberId
      ? (chat.members || []).find((m) => m.id === targetMemberId)
      : (chat.members || []).find((m) => m.role === "moderator") || (chat.members || [])[0] || null;
    if (!member) return false;

    const isManual = Boolean(matchInfo?.manual);
    const reasonDetail = String(watch?.reason || matchInfo?.summary || "").trim();
    const reasonSuffix = reasonDetail ? `（${reasonDetail}）` : "";
    const sysText = isManual
      ? `用户已确认浏览器人工操作完成${reasonSuffix}，已自动唤醒 @${member.label} 继续处理`
      : `浏览器实时监测检测到操作完成${reasonSuffix}，已自动唤醒 @${member.label} 继续处理`;

    this._appendTimeline(
      chat,
      {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "浏览器监测", roleTag: "" },
        text: sysText,
        meta: {
          eventType: "browser_watch_triggered",
          watchId: String(watch?.id || ""),
          memberId: member.id,
          memberLabel: member.label,
          manual: isManual,
          url: String(matchInfo?.url || watch?.lastUrl || ""),
        },
      },
      { incrementUnread: false },
    );

    const triggerPrompt = formatWatchTriggerPrompt(watch, matchInfo);
    void this._enqueueMemberTurn(chat.id, member.id, {
      triggerPrompt,
      fromLabel: isManual ? "我（浏览器完成确认）" : "浏览器实时监测",
      isAutoHandoff: true,
      interrupt: false,
    }).catch((err) => {
      this.logger.warn?.(`[collab] handleBrowserWatchTriggered enqueue failed (${chat.id}/${member.label}): ${err.message}`);
    });

    return true;
  }

  handleBrowserWatchTimeout(watch) {
    if (this._stopping || this._stopped) return false;
    const chatId = String(watch?.chatId || "").trim();
    if (!chatId) return false;
    const chat = this._getRawChat(chatId);
    if (!chat || !this._isChatLive(chat) || chat.status === "archived") return false;

    const reasonText = String(watch?.reason || "").trim();
    const reasonSuffix = reasonText ? `（${reasonText}）` : "";
    this._appendTimeline(
      chat,
      {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "浏览器监测", roleTag: "" },
        text: `浏览器实时监测已超时自动停止${reasonSuffix}，你完成页面操作后直接发消息回复即可继续处理。`,
        meta: {
          eventType: "browser_watch_timeout",
          watchId: String(watch?.id || ""),
          memberId: String(watch?.memberId || ""),
          memberLabel: String(watch?.memberLabel || ""),
        },
      },
      { incrementUnread: false },
    );
    return true;
  }

  // MARK: - Parallel Dispatch Batch & Fan-In Barrier

  _getRunningBatchesForChat(chat) {
    if (!chat?.id) return [];
    const byId = new Map();
    for (const entry of this._activeBatches.values()) {
      if (entry.chatId !== chat.id) continue;
      if (!entry.batch || entry.batch.status !== "running" || !entry.batch.id) continue;
      byId.set(entry.batch.id, entry.batch);
    }
    if (chat.activeDispatch && chat.activeDispatch.status === "running" && chat.activeDispatch.id) {
      if (!byId.has(chat.activeDispatch.id)) {
        byId.set(chat.activeDispatch.id, chat.activeDispatch);
      }
    }
    return [...byId.values()].sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  }

  _findLatestRunningBatchForChat(chatId) {
    let latest = null;
    for (const entry of this._activeBatches.values()) {
      if (entry.chatId !== chatId) continue;
      if (!entry.batch || entry.batch.status !== "running") continue;
      if (!latest || Number(entry.batch.createdAt || 0) >= Number(latest.createdAt || 0)) {
        latest = entry.batch;
      }
    }
    return latest;
  }

  _syncCheckpointActiveBatch(chat, cp) {
    if (!cp || typeof cp !== "object") return;
    const running = this._getRunningBatchesForChat(chat);
    const primary =
      chat?.activeDispatch?.status === "running"
        ? chat.activeDispatch
        : running.length > 0
          ? running[running.length - 1]
          : null;
    cp.activeBatch = primary ? cloneActiveBatchForCheckpoint(primary) : null;
    cp.activeBatches = running.map((b) => cloneActiveBatchForCheckpoint(b)).filter(Boolean);
  }

  _supersedeActiveBatchesForChat(chatId, { persist = true } = {}) {
    let changed = false;
    this._pendingAutoReflows.delete(chatId);
    this._autoReflowState.clearChat(chatId);
    const now = Date.now();
    for (const [batchId, entry] of this._activeBatches.entries()) {
      if (entry.chatId !== chatId) continue;
      entry.batch.notifyOnAllDone = false;
      if (entry.batch.status === "running") {
        entry.batch.status = "superseded";
        entry.batch.completedAt = now;
        changed = true;
      }
      this._activeBatches.delete(batchId);
    }
    const chat = this._getRawChat(chatId);
    if (chat?.activeDispatch && chat.activeDispatch.status === "running") {
      chat.activeDispatch.notifyOnAllDone = false;
      chat.activeDispatch.status = "superseded";
      chat.activeDispatch.completedAt = now;
      changed = true;
    }
    if (changed && persist && chat) {
      this._emitChatUpdated(chat);
    }
  }

  _settleRunningBatchTasksForMember(chat, memberId, status, resultSnippet = "") {
    if (!chat || !memberId) return;
    const matched = [];
    for (const entry of this._activeBatches.values()) {
      if (entry.chatId !== chat.id) continue;
      for (const t of entry.batch.tasks || []) {
        if (t.memberId === memberId && t.status === "running") {
          matched.push({ batchId: entry.batch.id, taskId: t.taskId });
        }
      }
    }
    if (chat.activeDispatch && chat.activeDispatch.status === "running") {
      for (const t of chat.activeDispatch.tasks || []) {
        if (t.memberId === memberId && t.status === "running") {
          if (!matched.some((x) => x.batchId === chat.activeDispatch.id && x.taskId === t.taskId)) {
            matched.push({ batchId: chat.activeDispatch.id, taskId: t.taskId });
          }
        }
      }
    }
    for (const item of matched) {
      this._settleBatchTask(chat, item.batchId, item.taskId, status, resultSnippet);
    }
  }

  _hasOtherActiveNonModeratorAgyWork(chat, excludeMemberId = "") {
    for (const m of chat?.members || []) {
      if (!m || m.engine !== "agy" || m.role === "moderator") continue;
      if (excludeMemberId && m.id === excludeMemberId) continue;
      const k = this._runtimeKey(chat.id, m.id);
      const rt = this._runtimes.get(k);
      if (rt?.busy || rt?.inTurn || (this._queues.get(k) || []).length > 0) {
        return true;
      }
    }
    return false;
  }

  _flushDeferredModeratorDispatches(chat, actor, turnCtx) {
    const items = turnCtx?.deferredDispatches;
    if (!Array.isArray(items) || items.length === 0) return null;
    turnCtx.deferredDispatches = [];
    if (!this._isChatLive(chat) || chat.status === "archived" || this._stopping || this._stopped) {
      return null;
    }

    const now = Date.now();
    const batchId = this._nextId("batch");
    const title =
      items.length === 1
        ? `派发给 ${items[0].member.label}`
        : `协作派发（${items.length} 项）`;
    const batch = {
      id: batchId,
      title,
      reason: "主管理同轮 handoff / invite_role 自动完结回流追踪",
      status: "running",
      createdBy: actor.id,
      createdAt: now,
      completedAt: 0,
      notifyOnAllDone: true,
      autoDispatchBatch: true,
      tasks: items.map((d) => ({
        taskId: d.taskId,
        memberId: d.member.id,
        memberLabel: d.member.label,
        role: d.member.role,
        specialty: normalizeSpecialty(d.member.specialty),
        ownedPaths: normalizeOwnedPaths(d.member.ownedPaths),
        taskSummary: d.taskSummary,
        mode: d.mode,
        status: "running",
        startedAt: now,
        finishedAt: 0,
        resultSnippet: "",
      })),
    };
    chat.activeDispatch = batch;
    this._activeBatches.set(batchId, { chatId: chat.id, batch });
    if (chat.checkpoint) {
      this._syncCheckpointActiveBatch(chat, chat.checkpoint);
    }
    this._emitChatUpdated(chat, { persist: false });

    for (const d of items) {
      void this._enqueueMemberTurn(chat.id, d.member.id, {
        ...d.enqueueOpts,
        batchId: batch.id,
        batchTaskId: d.taskId,
        batchTaskSummary: d.taskSummary,
      }).catch((err) => {
        this._settleBatchTask(chat, batch.id, d.taskId, "error", err?.message || "派发失败");
        this.logger.error?.(`[collab] deferred ${d.mode} to ${d.member.label} failed: ${err.message}`);
      });
    }
    return batch;
  }

  _hasPendingWorkerQuestionSince(chat, modId, lastModIdx, lastModTs) {
    return (chat?.pendingQuestions || []).some(
      (q) =>
        q &&
        q.status === "pending" &&
        q.memberRole !== "moderator" &&
        (!modId || q.memberId !== modId) &&
        (lastModIdx === -1 || lastModTs <= 0 || Number(q.createdAt || 0) >= lastModTs),
    );
  }

  _buildAutoReflowContext(chat, member, mod, opts = {}) {
    return buildAutoReflowSummaryPrompt({ chat, member, mod, excludeMsgId: opts.excludeMsgId || "" });
  }

  _dispatchOrQueueAutoReflow(chat, mod, member, reflowPrompt, lastModIdx, lastModTs) {
    const modKey = this._runtimeKey(chat.id, mod.id);
    const modRt = this._runtimes.get(modKey);
    if (modRt?.busy || modRt?.inTurn || (this._queues.get(modKey) || []).length > 0) {
      this._pendingAutoReflows.set(chat.id, { memberId: member?.id || "", memberLabel: member?.label || "子角色", reflowPrompt, requestedAt: Date.now(), deferredBatchFallback: false, lastModIdx, lastModTs });
      return false;
    }
    this._pendingAutoReflows.delete(chat.id);
    void this._enqueueMemberTurn(chat.id, mod.id, { triggerPrompt: reflowPrompt, fromLabel: "子角色完工回流", isAutoHandoff: true, interrupt: false }).catch((err) => {
      this.logger.error?.(`[collab] auto-reflow callback to ${mod.label} failed: ${err.message}`);
    });
    return true;
  }

  _handleWorkerAbortOrRemoveForAutoReflow(chat, member, { reason = "", statusWord = "已中止", hadActiveWork = false } = {}) {
    if (!chat?.id || !member || member.role === "moderator") return false;
    if (this._pendingAutoReflows.get(chat.id)?.deferredBatchFallback === true) {
      const flushed = this._flushPendingAutoReflow(chat, { fromAbortMember: member, abortReason: reason });
      if (flushed || this._pendingAutoReflows.get(chat.id)?.deferredBatchFallback !== true) this._autoReflowState.clearWaitBarrier(chat.id);
      return flushed;
    }
    if (!hadActiveWork || !this._autoReflowState.hasWaitBarrier(chat.id)) return false;
    if (this._stopping || this._stopped || !this._isChatLive(chat) || chat.status === "archived") { this._autoReflowState.clearChat(chat.id); return false; }
    if (this._hasOtherActiveNonModeratorAgyWork(chat, "") || this._getRunningBatchesForChat(chat).length > 0) return false;
    const mod = (chat.members || []).find((m) => m.role === "moderator" && m.engine === "agy");
    if (!mod) { this._autoReflowState.clearWaitBarrier(chat.id); return false; }
    const { lastModIdx, lastModTs } = findLastModeratorTimelineAnchor(chat, mod.id);
    if (this._hasPendingWorkerQuestionSince(chat, mod.id, lastModIdx, lastModTs)) { this._autoReflowState.clearWaitBarrier(chat.id); return false; }
    this._autoReflowState.consumeWaitBarrier(chat.id);
    return this._dispatchOrQueueAutoReflow(chat, mod, member, buildWaitBarrierAbortFallbackPrompt({ memberLabel: member.label, statusWord, reason }), lastModIdx, lastModTs);
  }

  _handleModeratorTurnEndForAutoReflow(chat, member, { turnSeq, ok = false, handedOffToWorker = false, hasDeferredReflowAction = false, explicitWaitAction = false, msgEntryId = "" } = {}) {
    if (!chat?.id || !member || member.role !== "moderator") return false;
    if (this._stopping || this._stopped || !this._isChatLive(chat) || chat.status === "archived") { this._autoReflowState.clearChat(chat.id); return false; }
    const modKey = this._runtimeKey(chat.id, member.id);
    const pending = this._pendingAutoReflows.get(chat.id);
    const decision = this._autoReflowState.evaluateModeratorTurnEnd({
      chatId: chat.id, turnSeq, ok, handedOffToWorker, hasDeferredReflowAction, clearBarrierOnDefer: explicitWaitAction,
      modQueueLen: (this._queues.get(modKey) || []).length,
      hasActiveWorkers: this._hasOtherActiveNonModeratorAgyWork(chat, ""),
      hasRunningBatches: this._getRunningBatchesForChat(chat).length > 0,
      hasPendingReflow: Boolean(pending), hasDeferredBatchFallback: pending?.deferredBatchFallback === true,
    });
    if (decision.clearBarrier) this._autoReflowState.clearWaitBarrier(chat.id);
    if (decision.action === "arm_barrier") {
      const { lastModIdx, lastModTs } = findLastModeratorTimelineAnchor(chat, member.id);
      this._autoReflowState.armWaitBarrier(chat.id, { reason: decision.reason, armedAt: Date.now(), lastModIdx, lastModTs });
      return true;
    }
    if (decision.action === "reflow_unobserved") {
      const lastItem = decision.unobservedCompletions[decision.unobservedCompletions.length - 1];
      const lastMember = (chat.members || []).find((m) => m.id === lastItem.memberId) || { id: lastItem.memberId, label: lastItem.memberLabel };
      const { lastModIdx, lastModTs, reflowPrompt } = this._buildAutoReflowContext(chat, lastMember, member, { excludeMsgId: msgEntryId });
      if (this._hasPendingWorkerQuestionSince(chat, member.id, lastModIdx, lastModTs)) return false;
      return this._dispatchOrQueueAutoReflow(chat, member, lastMember, reflowPrompt, lastModIdx, lastModTs);
    }
    return false;
  }

  _flushPendingAutoReflow(chat, { fromAbortMember = null, abortReason = "" } = {}) {
    const pending = chat?.id ? this._pendingAutoReflows.get(chat.id) : null;
    if (!pending) return false;
    if (this._stopping || this._stopped || !this._isChatLive(chat) || chat.status === "archived") {
      this._pendingAutoReflows.delete(chat.id); this._autoReflowState.clearChat(chat.id); return false;
    }
    const mod = (chat.members || []).find((m) => m.role === "moderator" && m.engine === "agy");
    if (!mod) { this._pendingAutoReflows.delete(chat.id); this._autoReflowState.clearWaitBarrier(chat.id); return false; }
    if (fromAbortMember && pending.deferredBatchFallback) {
      pending.reflowPrompt = `${pending.reflowPrompt}\n- 后续转交任务 @${fromAbortMember.label} 已中止：${String(abortReason || "手动中止").trim()}`;
    }
    // Never flush a deferredBatchFallback while unrelated moderator turns end if delegated workers are still active.
    if (this._hasOtherActiveNonModeratorAgyWork(chat, "") || this._getRunningBatchesForChat(chat).length > 0) {
      if (!pending.deferredBatchFallback) {
        this._pendingAutoReflows.delete(chat.id);
        const { lastModIdx, lastModTs } = findLastModeratorTimelineAnchor(chat, mod.id);
        this._autoReflowState.armWaitBarrier(chat.id, { reason: "auto_reflow_relay", armedAt: Date.now(), lastModIdx, lastModTs });
      }
      return false;
    }
    if (pending.deferredBatchFallback && !fromAbortMember) return false;
    if (this._hasPendingWorkerQuestionSince(chat, mod.id, pending.lastModIdx ?? -1, pending.lastModTs ?? 0)) {
      this._pendingAutoReflows.delete(chat.id); this._autoReflowState.clearWaitBarrier(chat.id); return false;
    }
    const modKey = this._runtimeKey(chat.id, mod.id);
    const modRt = this._runtimes.get(modKey);
    if (modRt?.busy || modRt?.inTurn || (this._queues.get(modKey) || []).length > 0) {
      if (fromAbortMember && pending.deferredBatchFallback) pending.deferredBatchFallback = false;
      return false;
    }
    this._pendingAutoReflows.delete(chat.id); this._autoReflowState.clearWaitBarrier(chat.id);
    void this._enqueueMemberTurn(chat.id, mod.id, { triggerPrompt: pending.reflowPrompt, fromLabel: "子角色完工回流", isAutoHandoff: true, interrupt: false }).catch((err) => {
      this.logger.error?.(`[collab] pending auto-reflow callback to ${mod.label} failed: ${err.message}`);
    });
    return true;
  }

  _maybeAutoReflowWorkerToModerator(chat, member, { job = null, actionResults = [], hasDeferredReflowAction = false } = {}) {
    if (!chat || !member || member.role === "moderator" || member.engine !== "agy") return false;
    if (this._stopping || this._stopped || !this._isChatLive(chat) || chat.status === "archived") {
      if (chat?.id) this._autoReflowState.clearChat(chat.id);
      return false;
    }
    if (job?.batchId) return false;
    const selfKey = this._runtimeKey(chat.id, member.id);
    const hasSucceededMrMerged = actionResults.some((r) => r && r.ok === true && r.type === "mr_merged");
    const decision = this._autoReflowState.evaluateWorkerCompletion({
      chatId: chat.id, isAutoHandoff: job?.isAutoHandoff === true, isMrMerged: Boolean(job?.mrContext?.mrMemberId) && hasSucceededMrMerged,
      hasDeferredReflowAction, explicitWaitOrModHandoff: isWaitOrModeratorHandoffAction(actionResults),
      selfQueueLen: (this._queues.get(selfKey) || []).length,
      hasOtherActiveWorkers: this._hasOtherActiveNonModeratorAgyWork(chat, member.id),
      hasRunningBatches: this._getRunningBatchesForChat(chat).length > 0,
    });
    if (decision.action === "suppress") { if (decision.clearBarrier) this._autoReflowState.clearWaitBarrier(chat.id); return false; }
    if (decision.action === "ignore_and_record") {
      this._autoReflowState.recordWorkerCompletionDuringModeratorTurn(chat.id, { memberId: member.id, memberLabel: member.label, completedAt: Date.now(), isAutoHandoff: Boolean(job?.isAutoHandoff) });
      return false;
    }
    if (decision.action === "ignore") return false;
    const mod = (chat.members || []).find((m) => m.role === "moderator" && m.engine === "agy");
    if (!mod) { this._autoReflowState.clearWaitBarrier(chat.id); return false; }
    if (decision.action === "defer_relay") {
      const { lastModIdx, lastModTs } = findLastModeratorTimelineAnchor(chat, mod.id);
      this._autoReflowState.armWaitBarrier(chat.id, { reason: decision.reason, armedAt: Date.now(), lastModIdx, lastModTs });
      return false;
    }
    const { lastModIdx, lastModTs, reflowPrompt } = this._buildAutoReflowContext(chat, member, mod);
    if (this._hasPendingWorkerQuestionSince(chat, mod.id, lastModIdx, lastModTs)) {
      this._pendingAutoReflows.delete(chat.id); this._autoReflowState.clearWaitBarrier(chat.id); return false;
    }
    this._autoReflowState.consumeWaitBarrier(chat.id);
    return this._dispatchOrQueueAutoReflow(chat, mod, member, reflowPrompt, lastModIdx, lastModTs);
  }

  _settleBatchTask(chat, batchId, taskId, status, resultSnippet = "", meta = {}) {
    if (!chat || !batchId || !taskId) return false;
    const entry = this._activeBatches.get(batchId);
    const batch = entry?.batch || (chat.activeDispatch?.id === batchId ? chat.activeDispatch : null);
    if (!batch || !Array.isArray(batch.tasks)) return false;
    const task = batch.tasks.find((t) => t.taskId === taskId);
    if (!task || task.status !== "running") return false;

    task.status = status;
    task.finishedAt = Date.now();
    task.resultSnippet = String(resultSnippet || "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (meta && typeof meta === "object") {
      if (meta.tier) task.tier = String(meta.tier);
      if (meta.deferredReflow !== undefined) task.deferredReflow = Boolean(meta.deferredReflow);
      if (meta.handedOffToWorker !== undefined) task.handedOffToWorker = Boolean(meta.handedOffToWorker);
    }

    if (chat.checkpoint) {
      this._syncCheckpointActiveBatch(chat, chat.checkpoint);
    }

    if (this._isChatLive(chat)) {
      this._emitChatUpdated(chat);
    }

    if (batch.status === "running" && batch.tasks.every((t) => t.status !== "running")) {
      this._finalizeBatch(chat, batch);
    }
    return true;
  }

  _finalizeBatch(chat, batch) {
    if (!batch || batch.status !== "running") return;
    this._activeBatches.delete(batch.id);

    const total = batch.tasks.length;
    const completed = batch.tasks.filter((t) => t.status === "done").length;
    const failed = batch.tasks.filter((t) => t.status === "error").length;
    const aborted = batch.tasks.filter((t) => t.status === "aborted").length;

    batch.status = failed === 0 && aborted === 0 ? "completed" : "partial_failed";
    batch.completedAt = Date.now();

    // If another parallel batch for this chat is still running, keep chat.activeDispatch pointing at it
    // so UI, prompts, and checkpoints remain accurate for remaining in-flight batches.
    if (chat.activeDispatch?.id === batch.id) {
      const nextRunning = this._findLatestRunningBatchForChat(chat.id);
      if (nextRunning) {
        chat.activeDispatch = nextRunning;
      }
    }
    if (chat.checkpoint) {
      this._syncCheckpointActiveBatch(chat, chat.checkpoint);
    }

    if (!this._isChatLive(chat) || chat.status === "archived") return;

    // Auto-tracked moderator handoff/invite_role batches: suppress redundant/premature wake-up when
    // every task explicitly handed off/waited (e.g. dev -> mod, ask_user_question, browser_watch),
    // or when a worker handed off to another active non-moderator agy worker (Scenario B will reflow at chain end).
    if (batch.autoDispatchBatch === true) {
      const allDeferred =
        batch.tasks.length > 0 && batch.tasks.every((t) => t.status === "done" && t.deferredReflow === true);
      const handedOffToActiveWorker =
        failed === 0 &&
        aborted === 0 &&
        batch.tasks.some((t) => t.handedOffToWorker === true) &&
        this._hasOtherActiveNonModeratorAgyWork(chat, "");
      if (allDeferred || handedOffToActiveWorker) {
        batch.autoReflowDeferred = true;
        if (handedOffToActiveWorker && !allDeferred) {
          const statusMap = { done: "完成", error: "失败", aborted: "中止" };
          const mod = (chat.members || []).find((m) => m.role === "moderator" && m.engine === "agy");
          const { lastModIdx, lastModTs } = mod ? findLastModeratorTimelineAnchor(chat, mod.id) : { lastModIdx: -1, lastModTs: 0 };
          const taskLines = batch.tasks.map((t) => {
            const spec = t.specialty ? `（${t.specialty}）` : "";
            return `- @${t.memberLabel}${spec} [${statusMap[t.status] || t.status}]：${t.resultSnippet || "（无摘要）"}`;
          });
          this._pendingAutoReflows.set(chat.id, {
            memberId: "",
            memberLabel: batch.title,
            reflowPrompt: [
              `[协作派发汇总：${batch.title}（后续转交任务中止兜底）]`,
              ...taskLines,
              "",
              "以上派发任务已完成，其转交的下游任务已中止；若为人工主动叫停/中止则勿擅自重启，请确认状态后向主人简洁汇报；否则请先核查原因并优先自主重排/续推（补派修复、改派角色或调整方案继续闭环，禁中途反问“要不要继续”）；仅当真实阻塞于不可逆高危外部操作、显式硬门禁或缺失外部凭据/人工交互时，才向主人汇报请求裁决。",
            ].join("\n"),
            requestedAt: Date.now(),
            deferredBatchFallback: true,
            lastModIdx,
            lastModTs,
          });
        } else if (allDeferred) {
          this._autoReflowState.clearWaitBarrier(chat.id);
        }
        if (completed > 0) {
          this._scheduleMemoryDistill(chat, "batch_done", { delayMs: 10000 });
        }
        return;
      }
    }

    const statusSummaryParts = [`${completed}/${total} 完成`];
    if (failed > 0) statusSummaryParts.push(`${failed} 失败`);
    if (aborted > 0) statusSummaryParts.push(`${aborted} 中止`);

    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: batch.autoDispatchBatch ? "协作派发" : "并行分工", roleTag: "" },
      text: `${batch.autoDispatchBatch ? "派发" : "并行批次"}「${batch.title}」已汇总（${statusSummaryParts.join(" · ")}）`,
      level: failed > 0 ? "warn" : "info",
      meta: {
        eventType: "dispatch_batch_done",
        batchId: batch.id,
        title: batch.title,
        total,
        completed,
        failed,
        aborted,
        workers: batch.tasks.map((t) => ({
          memberId: t.memberId,
          label: t.memberLabel,
          role: t.role,
          specialty: t.specialty || "",
          status: t.status,
        })),
      },
    });

    if (!batch.notifyOnAllDone || (completed === 0 && failed === 0)) {
      if (completed > 0) {
        this._scheduleMemoryDistill(chat, "batch_done", { delayMs: 10000 });
      }
      return;
    }
    if (completed > 0) {
      this._scheduleMemoryDistill(chat, "batch_done", { delayMs: 10000 });
    }

    const mod = (chat.members || []).find((m) => m.role === "moderator");
    if (!mod || mod.engine !== "agy") return;

    const statusMap = { done: "完成", error: "失败", aborted: "中止" };
    const reportLines = batch.tasks.map((t) => {
      const spec = t.specialty ? `（${t.specialty}）` : "";
      const st = statusMap[t.status] || t.status;
      const snip = t.resultSnippet || "（无摘要）";
      return `- @${t.memberLabel}${spec} [${st}]：${snip}`;
    });

    const fanInTitle = batch.autoDispatchBatch ? "协作派发汇总" : "并行分工批次汇总";
    const fanInPrompt = [
      `[${fanInTitle}：${batch.title}（${statusSummaryParts.join(" · ")}）]`,
      ...reportLines,
      "",
      "请综合以上全部并行结果，先判断整项任务是否已端到端彻底达标：若尚未达标（仍需测试验收、联调集成、缺陷修复或下一阶段开发），请直接自主决策并派发下一步，严禁做一步问一步或中途停下来向主人汇报反问；仅在整项任务端到端彻底达标（必要时可用 dismiss_role 清理不再需要的空闲动态角色），或遇到不可逆高危外部操作、显式硬门禁、缺失外部凭据/人工交互时，才统一收口向主人总结汇报。",
    ].join("\n");

    this._autoReflowState.clearWaitBarrier(chat.id);
    void this._enqueueMemberTurn(chat.id, mod.id, {
      triggerPrompt: fanInPrompt,
      fromLabel: fanInTitle,
      isAutoHandoff: true,
      interrupt: false,
    }).catch((err) => {
      this.logger.error?.(`[collab] batch fan-in callback to ${mod.label} failed: ${err.message}`);
    });
  }

  _executeAllocateRoles(chat, actor, action, sourceEntry, turnCtx) {
    if (actor.role !== "moderator") {
      throw new Error("仅「主管理」可执行 allocate_roles 动态分配角色");
    }

    const rawWorkers = Array.isArray(action.workers)
      ? action.workers
      : Array.isArray(action.roles)
        ? action.roles
        : [];
    if (rawWorkers.length === 0) {
      throw new Error("allocate_roles 需要提供非空的 workers 数组");
    }

    const planTitle = String(action.planTitle || action.title || "并行协作分工").trim().slice(0, 80) || "并行协作分工";
    const reason = String(action.reason || action.allocationReason || "").trim().slice(0, 240);
    const notifyOnAllDoneExplicit = action.notifyOnAllDone === true;
    const notifyOnAllDone = action.notifyOnAllDone !== false;
    const effScaling = this._getEffectiveScaling(chat);

    const workersInput = rawWorkers.slice(0, 12);
    const metaOpts = {
      sanitizeLabel: sanitizeMemberLabel,
      normalizeSpecialty,
      normalizeOwnedPaths,
      normalizeProvider: normalizeProviderId,
    };
    const candidateMeta = extractAllocateRolesMeta(action, metaOpts);
    const turnRecords = turnCtx
      ? Array.isArray(turnCtx.allocatedBatches) ? turnCtx.allocatedBatches : (turnCtx.allocatedBatches = [])
      : null;
    if (!this._sourceEntryAllocatedBatches) this._sourceEntryAllocatedBatches = new Map();
    const sourceKey = sourceEntry?.id ? `${chat.id}:${sourceEntry.id}` : "";
    const sourceRecords = sourceKey ? this._sourceEntryAllocatedBatches.get(sourceKey) || [] : [];
    const earlyDup =
      findDuplicateAllocationRecord(turnRecords, candidateMeta) ||
      findDuplicateAllocationRecord(sourceRecords, candidateMeta);
    if (earlyDup) return buildAllocateDedupResult(earlyDup, { planTitle, reason });

    const { items, skippedNotes } = prepareAllocateRolesItems(workersInput, {
      roleTemplates: ROLE_TEMPLATES,
      normalizeSpecialty,
      normalizeOwnedPaths,
      normalizeCurrentTask,
    });
    const now = Date.now();
    const plan = resolveAllocateRolesPlan(chat.members, items, {
      checkSpawnCap: (role, pending) => checkAllocateRolesSpawnCap(chat.members, role, effScaling, pending),
      isMemberIdle: (memberId) => this._isMemberIdle(chat.id, memberId),
      getMemberCwd: (m) => this.getEffectiveCwd(chat, m),
      getMemberLoad: (m) => this._getMemberLoad(chat.id, m.id),
      ...metaOpts,
    });
    const capNotes = plan.capNotes;
    skippedNotes.push(...plan.skippedNotes);

    const lateDup =
      findDuplicateAllocationRecord(turnRecords, candidateMeta, { targetMemberIds: plan.existingMemberIds }) ||
      findDuplicateAllocationRecord(sourceRecords, candidateMeta, { targetMemberIds: plan.existingMemberIds });
    if (lateDup) return buildAllocateDedupResult(lateDup, { planTitle, reason });

    const allocations = [];
    const spawnedByVirtualId = new Map();
    for (const entry of plan.planned) {
      const { item, mode: allocMode, wasClaimedBefore } = entry;
      const { raw, role, specialty, ownedPaths, taskText, taskSummary, cwd, isolateWorktree } = item;
      let member = entry.member;
      if (allocMode === "spawned") {
        const realMember = this._addAgyMemberSync(chat, {
          role,
          label: item.label,
          specialty,
          ownedPaths,
          currentTask: taskSummary,
          cwd,
          model: String(raw.model || "").trim(),
          effort: raw.effort || "",
          mode: raw.mode || "",
          provider: item.provider,
          permissionMode: raw.permissionMode || "",
          systemPrompt: raw.systemPrompt || "",
          isolateWorktree,
          dynamic: true,
          allocatedBy: "moderator",
          allocationReason: reason,
        });
        spawnedByVirtualId.set(member.id, realMember);
        member = realMember;
      } else {
        if (member?.isVirtual) member = spawnedByVirtualId.get(member.id) || null;
        if (!member) continue;
        if (allocMode === "reused") {
          if (specialty) member.specialty = specialty;
          if (ownedPaths.length > 0) member.ownedPaths = ownedPaths;
          if (taskSummary) member.currentTask = taskSummary;
          if (reason) member.allocationReason = reason;
          if (raw.isolateWorktree !== undefined) member.isolateWorktree = isolateWorktree;
        } else if (allocMode === "cap_queued" && !wasClaimedBefore && this._isMemberIdle(chat.id, member.id)) {
          if (specialty && !member.specialty) member.specialty = specialty;
          if (ownedPaths.length > 0 && (!Array.isArray(member.ownedPaths) || member.ownedPaths.length === 0)) {
            member.ownedPaths = ownedPaths;
          }
          if (taskSummary && !member.currentTask) member.currentTask = taskSummary;
        }
      }

      allocations.push({
        taskId: this._nextId("task"),
        member,
        memberId: member.id,
        label: member.label,
        role: member.role,
        specialty: specialty || member.specialty || "",
        ownedPaths: ownedPaths.length > 0 ? ownedPaths : member.ownedPaths || [],
        taskText,
        taskSummary: taskSummary || member.currentTask || "",
        mode: allocMode,
      });
    }

    const dispatched = allocations.filter((a) => Boolean(a.taskText));
    if (dispatched.length === 0) {
      const hasMissingTask = skippedNotes.some((n) => n.includes("缺少 workers[].task"));
      const summary =
        [...capNotes, ...skippedNotes].filter(Boolean).join("；") ||
        "缺少 workers[].task 字段导致未启动任何任务";
      return {
        type: "allocate_roles",
        ok: false,
        label: hasMissingTask
          ? "未启动任何任务（缺少 workers[].task）"
          : !effScaling.enabled
            ? "动态扩容已关闭，未分配角色"
            : "未分配任何角色",
        summary,
        batchId: "",
        planTitle,
        reason,
        allocations: [],
      };
    }

    let batch = null;
    if (dispatched.length > 0) {
      const batchId = this._nextId("batch");
      batch = {
        id: batchId,
        title: planTitle,
        reason,
        status: "running",
        createdBy: actor.id,
        createdAt: now,
        completedAt: 0,
        notifyOnAllDone,
        notifyOnAllDoneExplicit,
        tasks: dispatched.map((a) => ({
          taskId: a.taskId,
          memberId: a.memberId,
          memberLabel: a.label,
          role: a.role,
          specialty: a.specialty,
          ownedPaths: [...a.ownedPaths],
          taskSummary: a.taskSummary,
          mode: a.mode,
          status: "running",
          startedAt: now,
          finishedAt: 0,
          resultSnippet: "",
        })),
      };
      chat.activeDispatch = batch;
      this._activeBatches.set(batchId, { chatId: chat.id, batch });
      const allocRecord = {
        ...candidateMeta,
        batchId,
        planTitle,
        memberIds: [...new Set(dispatched.map((a) => a.memberId))],
      };
      if (turnRecords) turnRecords.push(allocRecord);
      if (sourceKey) storeSourceEntryAllocationRecord(this._sourceEntryAllocatedBatches, sourceKey, allocRecord);
    }

    chat.updatedAt = Date.now();
    this._emitChatUpdated(chat);

    if (batch && dispatched.length > 0) {
      // Burst-prewarm N matching engine standby processes in parallel before enqueuing worker turns
      if (this.sessionPoolManager && typeof this.sessionPoolManager.prewarmBurst === "function") {
        const burstGroups = new Map();
        for (const a of dispatched) {
          if (!a.member || a.member.engine !== "agy" || a.member.conversationId) continue;
          const profile = this._buildPoolProfileForMember(chat, a.member);
          const group = burstGroups.get(profile.profileKey);
          if (group) {
            group.count += 1;
          } else {
            burstGroups.set(profile.profileKey, { profile, count: 1 });
          }
        }
        for (const { profile, count } of burstGroups.values()) {
          const hasFactory =
            typeof this.sessionPoolManager._resolveFactory === "function"
              ? Boolean(this.sessionPoolManager._resolveFactory(profile.provider))
              : true;
          if (!hasFactory) continue;
          void Promise.resolve(this.sessionPoolManager.prewarmBurst(profile, count)).catch(() => {});
        }
      }

      for (const a of dispatched) {
        const siblings = dispatched
          .filter((other) => other.taskId !== a.taskId)
          .map((other) => {
            const spec = other.specialty ? `(${other.specialty})` : "";
            const paths = other.ownedPaths.length ? ` 负责[${other.ownedPaths.join(",")}]` : "";
            return `@${other.label}${spec}${paths}`;
          });
        const batchHeader = [
          `[并行分工批次：${planTitle}（共 ${dispatched.length} 项任务，batch=${batch.id}）]`,
          `- 你的角色：@${a.label}${a.specialty ? `（专长：${a.specialty}）` : ""}`,
          `- 负责文件/目录边界：${a.ownedPaths.length ? a.ownedPaths.join("、") : "按任务说明执行（严禁修改同伴负责的文件）"}`,
          ...(siblings.length > 0 ? [`- 同批次协作同伴：${siblings.join("；")}`] : []),
          notifyOnAllDone
            ? "- 汇报规则：完成后直接输出清晰简洁的结构化完成报告即可，**无需手动 handoff @主管理**（系统会在全批次完成后自动统一汇总回调主管理）；仅遇阻塞或需紧急变更共享契约时再主动 handoff。"
            : "- 汇报规则：完成后直接输出清晰简洁的结构化完成报告。",
        ].join("\n");

        const fullTaskPrompt = `${batchHeader}\n\n【你的具体任务】\n${a.taskText}`;
        void this._enqueueMemberTurn(chat.id, a.memberId, {
          triggerPrompt: fullTaskPrompt,
          ...(dispatched.length === 1 ? { tierClassificationPrompt: a.taskText } : {}),
          fromLabel: actor.label,
          ownerEntryId: sourceEntry.id,
          replyToForAnswer: {
            id: sourceEntry.id,
            author: actor.label,
            senderMemberId: actor.id,
            senderRole: actor.role,
            snippet: `${planTitle}：${a.taskSummary || a.taskText}`.slice(0, 140),
          },
          interrupt: false,
          isAutoHandoff: true,
          batchId: batch.id,
          batchTaskId: a.taskId,
          batchTaskSummary: a.taskSummary,
        }).catch((err) => {
          this.logger.error?.(`[collab] allocate_roles task for ${a.label} failed: ${err.message}`);
        });
      }
    }

    const spawnedCount = allocations.filter((a) => a.mode === "spawned").length;
    const reusedCount = allocations.filter((a) => a.mode === "reused").length;
    const queuedCount = allocations.filter((a) => a.mode === "cap_queued").length;
    const modeParts = [];
    if (spawnedCount > 0) modeParts.push(`新增 ${spawnedCount}`);
    if (reusedCount > 0) modeParts.push(`复用 ${reusedCount}`);
    if (queuedCount > 0) modeParts.push(`排队 ${queuedCount}`);

    const labelStr = `已并行分配 ${allocations.length} 个任务${modeParts.length ? `（${modeParts.join(" · ")}）` : ""}`;
    const workerSummary = allocations
      .map((a) => `${a.label}${a.specialty ? `(${a.specialty})` : ""}`)
      .join("、");
    const extraNotes = [...capNotes, ...skippedNotes].filter(Boolean);
    const summaryStr = extraNotes.length > 0 ? `${workerSummary}；${extraNotes.join("；")}` : workerSummary;

    return {
      type: "allocate_roles",
      ok: true,
      label: labelStr,
      summary: summaryStr.slice(0, 300),
      batchId: batch?.id || "",
      planTitle,
      reason,
      allocations: allocations.map((a) => ({
        taskId: a.taskId,
        memberId: a.memberId,
        label: a.label,
        role: a.role,
        specialty: a.specialty,
        ownedPaths: a.ownedPaths,
        taskSummary: a.taskSummary,
        mode: a.mode,
      })),
    };
  }

  // MARK: - Group Actions & Agent-to-Agent Handoff Guardrails

  async _executeGroupAction(chat, actor, action, sourceEntry, turnCtx = null) {
    const type = String(action?.type || "").trim();
    const base = { type, ok: false, label: type, summary: "" };

    if (NEXT_STEPS_ACTION_TYPES.has(type.toLowerCase())) {
      return {
        ...base,
        type: type.toLowerCase(),
        ok: true,
        ignored: true,
        label: "下一步建议已挂载",
        summary: "由消息下方建议按钮展示",
      };
    }

    const queueLookupContinuation = (followUpPrompt, fromLabel, logTag) => {
      if (turnCtx && Array.isArray(turnCtx.pendingLookupContinuations)) {
        turnCtx.pendingLookupContinuations.push({ prompt: followUpPrompt, fromLabel });
        return;
      }
      void this._enqueueMemberTurn(chat.id, actor.id, {
        triggerPrompt: followUpPrompt,
        fromLabel,
        ownerEntryId: sourceEntry.id,
        isAutoHandoff: true,
        skipIncrementalMemoryRecall: true,
        interrupt: false,
      }).catch((err) => {
        this.logger.error?.(`[collab] ${logTag} continuation failed for ${actor.label}: ${err.message}`);
      });
    };

    try {
      switch (type) {
        case "allocate_roles": {
          return this._executeAllocateRoles(chat, actor, action, sourceEntry, turnCtx);
        }

        case "create_automation": {
          const store = this.deps.automationStore;
          if (!store) throw new Error("App 定时任务存储不可用");
          const mode = this._getEffectivePermissionMode(chat, actor);
          if (mode === "readonly" || turnCtx?.mode === "plan") {
            throw new Error("只读或规划模式下无法创建定时任务");
          }
          const ownerEntry = turnCtx?.ownerEntry;
          if (!ownerEntry) {
            throw new Error("仅可根据主人在本对话中的直接指令创建定时任务");
          }
          if (automationCreationIntent(ownerEntry.text) === "forbidden") {
            throw new Error("主人明确要求不要创建定时任务");
          }

          const permissionMode = String(action.permissionMode || "").trim() || mode;
          const workspaceId = String(action.workspaceId || "").trim() || chat.workspaceId;
          const sourceCwd = this.getEffectiveCwd(chat);
          const cwd = String(action.cwd || "").trim() || sourceCwd;
          if (mode === "safe_auto") {
            if (permissionMode === "full_auto") throw new Error("定时任务权限不能高于当前安全自动模式");
            const folders = [sourceCwd, ...this.getEffectiveAddDirs(chat, null, sourceCwd)];
            if (workspaceId !== chat.workspaceId || !folders.some((dir) => isSameOrInsideNormalizedPath(cwd, dir))) {
              throw new Error("安全自动模式下仅可在当前工作区创建定时任务");
            }
          }

          for (const field of ["enabled", "isolateWorktree", "notifyMacOs"]) {
            if (action[field] !== undefined && typeof action[field] !== "boolean") {
              throw new Error(`${field} 必须为布尔值 true 或 false`);
            }
          }
          const scheduleType = String(action.scheduleType || "cron").trim();
          const input = {
            name: String(action.name ?? "").trim(),
            prompt: String(action.prompt ?? "").trim(),
            scheduleType,
            runAt: scheduleType === "once" ? parseAutomationRunAt(action.runAt) : 0,
            cronExpr:
              scheduleType === "cron" && typeof action.cronExpr === "string"
                ? action.cronExpr.trim().replace(/\s+/g, " ")
                : "",
            intervalMinutes: scheduleType === "interval" ? parseStrictIntervalMinutes(action.intervalMinutes) : 0,
            enabled: action.enabled ?? true,
            workspaceId,
            cwd,
            permissionMode,
            model: String(action.model || "").trim(),
            effort: String(action.effort || "").trim(),
            isolateWorktree: action.isolateWorktree ?? false,
            notifyMacOs: action.notifyMacOs ?? false,
          };
          // All roles responding to one owner message share its saved task IDs.
          const key = createHash("sha256").update(JSON.stringify(input)).digest("hex");
          const savedId = ownerEntry.meta?.automationTaskIds?.[key];
          let task = savedId && store.get(savedId);
          if (!task) {
            const existingIds = new Set(store.list().map((item) => item.id));
            try {
              task = store.create(input);
            } catch (err) {
              const unsaved = store.list().find((item) => !existingIds.has(item.id));
              if (unsaved) {
                try {
                  store.delete(unsaved.id);
                } catch {}
              }
              throw err;
            }
            ownerEntry.meta ??= {};
            ownerEntry.meta.automationTaskIds ??= {};
            ownerEntry.meta.automationTaskIds[key] = task.id;
          }
          const time = new Date(task.nextRunAt || task.runAt || task.createdAt).toLocaleString("zh-CN", {
            hour12: false,
            timeZoneName: "short",
          });
          const timeLabel = task.enabled ? "下次执行" : task.runAt ? "未启用，计划时间" : "未启用，保存于";
          return {
            ...base,
            ok: true,
            deduplicated: task.id === savedId,
            label: task.id === savedId ? `本条指令已保存定时任务「${task.name}」` : `已创建定时任务「${task.name}」`,
            summary: `${task.id} · ${timeLabel} ${time}`,
            taskId: task.id,
            scheduleType: task.scheduleType,
            enabled: task.enabled,
            runAt: task.runAt,
            nextRunAt: task.nextRunAt,
          };
        }

        case "dismiss_role": {
          if (actor.role !== "moderator") {
            throw new Error("仅「主管理」可执行 dismiss_role 移出角色");
          }
          const target = this._resolveMemberRef(chat, action.target || action.memberId);
          if (!target) throw new Error(`群内找不到目标角色: ${action.target || action.memberId}`);
          if (target.builtin || target.role === "moderator") {
            throw new Error("不能移出群内内置的「主管理」");
          }
          const force = action.force === true;
          const isIdle = this._isMemberIdle(chat.id, target.id);
          if (!isIdle && !force) {
            return {
              ...base,
              ok: false,
              label: `${target.label} 仍在执行或排队中，未移出`,
              summary: "等待其空闲后再移出，或显式传 force:true 强制移出",
              memberId: target.id,
              memberLabel: target.label,
              role: target.role,
              ...(target.specialty ? { specialty: target.specialty } : {}),
            };
          }
          const reason = String(action.reason || "任务收口，释放空闲角色").trim();
          await this.removeMember(chat.id, target.id, { reason });
          return {
            ...base,
            ok: true,
            label: `已移出 ${target.label}`,
            summary: reason,
            memberId: target.id,
            memberLabel: target.label,
            role: target.role,
            ...(target.specialty ? { specialty: target.specialty } : {}),
            reason,
          };
        }

        case "update_role": {
          if (actor.role !== "moderator") {
            throw new Error("仅「主管理」可执行 update_role 调整角色分工");
          }
          const target = this._resolveMemberRef(chat, action.target || action.memberId);
          if (!target) throw new Error(`群内找不到目标角色: ${action.target || action.memberId}`);
          const patch = {};
          if (action.specialty !== undefined || action.focus !== undefined) {
            patch.specialty = action.specialty !== undefined ? action.specialty : action.focus;
          }
          if (action.ownedPaths !== undefined) patch.ownedPaths = action.ownedPaths;
          if (action.currentTask !== undefined || action.taskSummary !== undefined) {
            patch.currentTask = action.currentTask !== undefined ? action.currentTask : action.taskSummary;
          }
          if (action.isolateWorktree !== undefined) patch.isolateWorktree = Boolean(action.isolateWorktree);
          if (action.provider !== undefined) patch.provider = action.provider;
          if (action.permissionMode !== undefined) patch.permissionMode = action.permissionMode;
          const updated = this.updateMember(chat.id, target.id, patch);
          const m = updated.member;
          const descParts = [
            m.specialty ? `专长=${m.specialty}` : "",
            m.ownedPaths?.length ? `范围=${m.ownedPaths.join(",")}` : "",
            m.currentTask ? `任务=${m.currentTask}` : "",
          ].filter(Boolean);
          return {
            ...base,
            ok: true,
            label: `已更新 ${m.label} 分工`,
            summary: descParts.join(" · ") || "分工信息已更新",
            memberId: m.id,
            memberLabel: m.label,
            role: m.role,
            ...(m.specialty ? { specialty: m.specialty } : {}),
            ...(m.ownedPaths?.length ? { ownedPaths: m.ownedPaths } : {}),
            ...(m.currentTask ? { currentTask: m.currentTask } : {}),
          };
        }

        case "invite_role": {
          const inviteMrUrl = firstNonEmpty(action.mrUrl, action.prUrl, action.url);
          const inviteRepoId = firstNonEmpty(action.repoId);
          const inviteMrId = firstNonEmpty(action.mrId, action.prNumber, action.number);
          const inviteRepoName = firstNonEmpty(action.repoName, action.repo);
          const inviteRepoPath = firstNonEmpty(action.repoPath);
          const inviteWorktreePath = firstNonEmpty(action.worktreePath);
          const inviteAuthor = firstNonEmpty(action.author);
          const inviteRequesterId = firstNonEmpty(action.requesterId);
          const inviteRequesterName = firstNonEmpty(action.requesterName);
          const inviteRequesterMsgId = firstNonEmpty(action.requesterMsgId);
          const inviteReplySessionId = firstNonEmpty(action.replySessionId);
          const invitePreferredReviewer = firstNonEmpty(action.preferredReviewer);
          const inviteNote = firstNonEmpty(action.note);
          const res = await this.inviteMember(
            chat.id,
            {
              role: action.role || "dev",
              reviewMode: action.reviewMode || action.mrReviewMode || "",
              label: action.label || "",
              specialty: action.specialty || action.focus || "",
              ownedPaths: action.ownedPaths,
              currentTask: action.currentTask || action.taskSummary || "",
              allocationReason: action.allocationReason || action.reason || "",
              isolateWorktree: Boolean(action.isolateWorktree),
              reuseIdle: Boolean(action.reuseIdle),
              cwd: action.cwd || "",
              model: action.model || "",
              provider: action.provider || "",
              permissionMode: action.permissionMode || "",
              systemPrompt: action.systemPrompt || "",
              ...(inviteMrUrl ? { mrUrl: inviteMrUrl } : {}),
              ...(inviteRepoId ? { repoId: inviteRepoId } : {}),
              ...(inviteMrId ? { mrId: inviteMrId } : {}),
              ...(inviteRepoName ? { repoName: inviteRepoName } : {}),
              ...(inviteRepoPath ? { repoPath: inviteRepoPath } : {}),
              ...(inviteWorktreePath ? { worktreePath: inviteWorktreePath } : {}),
              ...(inviteAuthor ? { author: inviteAuthor } : {}),
              ...(inviteRequesterId ? { requesterId: inviteRequesterId } : {}),
              ...(inviteRequesterName ? { requesterName: inviteRequesterName } : {}),
              ...(inviteRequesterMsgId ? { requesterMsgId: inviteRequesterMsgId } : {}),
              ...(inviteReplySessionId ? { replySessionId: inviteReplySessionId } : {}),
              allowApprove: action.allowApprove,
              prepareWorktree: Boolean(action.prepareWorktree),
              autoMerge: action.autoMerge,
              ...(invitePreferredReviewer ? { preferredReviewer: invitePreferredReviewer } : {}),
              requestInitialReview: action.requestInitialReview,
              ...(inviteNote ? { note: inviteNote } : {}),
              initialMessage: firstNonEmptyString(action.initialMessage, action.prompt, action.task, action.message),
            },
            {
              invitedBy: actor.label,
              allocatedBy: actor.role === "moderator" ? "moderator" : actor.id,
              bypassCap: false,
              onEnqueueTurn: turnCtx?.handoffTargets
                ? (targetMember, enqueueOpts) => {
                    if (!targetMember) return false;
                    if (turnCtx.handoffTargets.has(targetMember.id)) return false;
                    turnCtx.handoffTargets.add(targetMember.id);
                    if (
                      actor.role === "moderator" &&
                      Array.isArray(turnCtx.deferredDispatches) &&
                      targetMember.engine === "agy" &&
                      targetMember.role !== "moderator" &&
                      targetMember.id !== actor.id
                    ) {
                      turnCtx.deferredDispatches.push({
                        member: targetMember,
                        taskId: this._nextId("task"),
                        taskSummary: normalizeCurrentTask(enqueueOpts?.triggerPrompt || ""),
                        mode: "invite_role",
                        enqueueOpts,
                      });
                    } else {
                      void this._enqueueMemberTurn(chat.id, targetMember.id, enqueueOpts).catch((err) => {
                        this.logger.error?.(
                          `[collab] initialMessage for ${targetMember.label} failed: ${err.message}`,
                        );
                      });
                    }
                    return true;
                  }
                : null,
            },
          );
          const mrBadge = res.member.mr
            ? `${res.member.mr.repoName} !${res.member.mr.mrId}`
            : res.member.peerMr?.mrId
              ? `${res.member.peerMr.repoName || ""} !${res.member.peerMr.mrId}`.trim()
              : res.member.specialty || res.member.roleTag;
          return {
            ...base,
            ok: true,
            enqueued: Boolean(res.enqueued),
            label: res.reused ? `已复用 ${res.member.label}` : `已拉入 ${res.member.label}`,
            summary: res.member.role === "mr_review" ? mrBadge : res.member.specialty || res.member.roleTag,
            memberId: res.member.id,
            memberLabel: res.member.label,
            role: res.member.role,
            ...(res.member.specialty ? { specialty: res.member.specialty } : {}),
            ...(res.member.ownedPaths?.length ? { ownedPaths: res.member.ownedPaths } : {}),
            ...(res.member.currentTask ? { currentTask: res.member.currentTask } : {}),
            ...(action.allocationReason || action.reason
              ? { reason: String(action.allocationReason || action.reason).trim() }
              : {}),
            mode: res.reused ? "reused" : "spawned",
          };
        }

        case "handoff": {
          const shouldInterrupt =
            action.interrupt === true || String(action.delivery || "").toLowerCase() === "interrupt";
          const target = this._resolveMemberRef(chat, action.target || action.memberId, {
            preferIdle: !shouldInterrupt,
          });
          if (!target) throw new Error(`群内找不到目标角色: ${action.target}`);
          if (target.id === actor.id) throw new Error("不能向自己发起交接");

          const msgText = firstNonEmptyString(action.message, action.text);
          if (!msgText) throw new Error("handoff 缺少 message 内容");

          if (target.engine === "mr_gateway") {
            // Handoff to MR评审 gateway -> send outbound external review group message!
            const sent = await this._handleMessageToMrGateway(chat, target, {
              text: msgText,
              fromLabel: actor.label,
              replyTo: {
                id: sourceEntry.id,
                author: actor.label,
                senderMemberId: actor.id,
                senderRole: actor.role,
                snippet: msgText.slice(0, 140),
              },
            });
            return {
              ...base,
              ok: true,
              label: `已交由 ${target.label} 发往评审群`,
              summary: sent?.text ? sent.text.slice(0, 120) : msgText.slice(0, 120),
            };
          }

          if (turnCtx?.handoffTargets?.has(target.id)) {
            return {
              ...base,
              ok: false,
              deduplicated: true,
              label: `同轮重复交接 @${target.label} 已忽略`,
              summary: "单轮内同一目标仅执行一次交接",
            };
          }
          turnCtx?.handoffTargets?.add(target.id);

          const targetKey = this._runtimeKey(chat.id, target.id);
          const targetWasBusy = Boolean(this._runtimes.get(targetKey)?.busy || this._runtimes.get(targetKey)?.inTurn);
          const shouldClearQueue = action.clearQueue === true;

          const enqueueOpts = {
            triggerPrompt: msgText,
            fromLabel: actor.label,
            ownerEntryId: sourceEntry.id,
            replyToForAnswer: {
              id: sourceEntry.id,
              author: actor.label,
              senderMemberId: actor.id,
              senderRole: actor.role,
              snippet: msgText.slice(0, 140),
            },
            interrupt: shouldInterrupt,
            clearQueue: shouldClearQueue,
            interruptReason: `收到来自「${actor.label}」的优先打断交接`,
            isAutoHandoff: true,
          };
          if (
            actor.role === "moderator" &&
            Array.isArray(turnCtx?.deferredDispatches) &&
            target.engine === "agy" &&
            target.role !== "moderator"
          ) {
            turnCtx.deferredDispatches.push({
              member: target,
              taskId: this._nextId("task"),
              taskSummary: normalizeCurrentTask(msgText),
              mode: "handoff",
              enqueueOpts,
            });
          } else {
            void this._enqueueMemberTurn(chat.id, target.id, enqueueOpts).catch((err) => {
              this.logger.error?.(`[collab] handoff to ${target.label} failed: ${err.message}`);
            });
          }

          const handoffLabel = targetWasBusy
            ? shouldInterrupt
              ? `已立即打断并交接给 @${target.label}`
              : `已排队交接给 @${target.label}`
            : `已交接给 @${target.label}`;

          return {
            ...base,
            ok: true,
            label: handoffLabel,
            summary: msgText.slice(0, 120),
            memberId: target.id,
            memberLabel: target.label,
            role: target.role,
          };
        }

        case "abort_member": {
          const target = this._resolveMemberRef(chat, action.target || action.memberId);
          if (!target) throw new Error(`群内找不到目标角色: ${action.target}`);
          const reason = String(action.reason || `由 ${actor.label} 发起打断`).trim();
          const clearQueue = action.clearQueue !== false;
          const res = await this.abortMemberTurn(chat.id, target.id, reason, { clearQueue });
          return {
            ...base,
            ok: true,
            label: `已打断 @${target.label}`,
            summary: res.clearedCount > 0 ? `${reason}（并清空 ${res.clearedCount} 条排队）` : reason,
          };
        }

        case "mr_control": {
          const target =
            this._resolveMemberRef(chat, action.target || action.memberId) ||
            chat.members.find((m) => m.role === "mr_review" && m.engine === "mr_gateway");
          if (!target || target.role !== "mr_review" || target.engine !== "mr_gateway") {
            throw new Error("群内没有「跟踪本人 MR」网关角色");
          }
          const res = await this.mrControl(chat.id, target.id, {
            action: action.action || "send_group",
            text: action.text || "",
            preferredReviewer: action.preferredReviewer || action.reviewer || "",
            reason: action.reason || `${actor.label} 发起操作`,
            mentionReviewer: action.mentionReviewer ?? true,
            mentionTarget: action.mentionTarget ?? null,
            mentions: Array.isArray(action.mentions) ? action.mentions : undefined,
            silent: Boolean(action.silent),
          });
          return {
            ...base,
            ok: true,
            label: `${target.label} · ${action.action || "send_group"}`,
            summary: res?.summary || "已执行",
          };
        }

        case "mr_merged": {
          const target =
            this._resolveMemberRef(chat, action.target || action.memberId) ||
            chat.members.find(
              (m) => m.role === "mr_review" && m.engine === "mr_gateway" && ACTIVE_MR_STATUSES.has(m.status),
            );
          if (!target || target.role !== "mr_review" || target.engine !== "mr_gateway") {
            return { ...base, ok: true, label: "MR 已合并", summary: action.summary || "" };
          }
          await this._verifyAndFinalizeMrMerged(chat, target, actor.label, action.summary || "");
          return {
            ...base,
            ok: true,
            label: `已确认合并 ${target.mr.repoName} !${target.mr.mrId}`,
            summary: action.summary || "已归档 MR 监听并清理托管 worktree",
          };
        }

        case "send_external_reply": {
          const canSendExternal =
            actor.role === "moderator" ||
            ((actor.role === "mr_review" || actor.role === "code_review") && actor.engine === "agy");
          if (!canSendExternal) {
            throw new Error("仅「主管理」或「MR 评审（他人 PR/MR）」角色可直接回发外部会话消息，其他角色请 handoff 给主管理");
          }
          const targetSessionId = String(
            action.sessionId || actor.peerMr?.replySessionId || chat.linkedSession?.sessionId || "",
          ).trim();
          const msgText = String(action.text || "").trim();
          if (!targetSessionId || !msgText) throw new Error("缺少目标外部会话 sessionId 或发送正文");
          const {
            type: _aType,
            text: _aText,
            sessionId: _aSid,
            refMsgId: _aRef,
            mentions: _aMentions,
            mentionSender: _aMentionSender,
            channel: _aChannel,
            ...extraActionFields
          } = action;
          const sent = await this.sendResultToExternalSession(chat.id, {
            sessionId: targetSessionId,
            text: msgText,
            refMsgId: action.refMsgId !== undefined ? action.refMsgId : action.mentionSender ? "auto" : null,
            mentions: Array.isArray(action.mentions) ? action.mentions : [],
            mentionSender: Boolean(action.mentionSender),
            authorLabel: actor.label,
            channel: action.channel || "",
            extraMeta: extraActionFields,
          });
          this._scheduleMemoryDistill(chat, "external_reply", { delayMs: 10000 });
          return {
            ...base,
            ok: true,
            label: `已回发外部会话 · ${sent.sessionTitle || targetSessionId}`,
            summary: sent.sentText.slice(0, 120),
          };
        }

        case "update_chat": {
          this.updateChat(chat.id, {
            title: action.title,
            defaultCwd: action.defaultCwd,
            ...(action.workspaceId !== undefined ? { workspaceId: action.workspaceId } : {}),
            autoReplyOnComplete: action.autoReplyOnComplete,
          });
          return {
            ...base,
            ok: true,
            label: "已更新协作群信息",
            summary: action.title || action.defaultCwd || "配置已更新",
          };
        }

        case "register_resource": {
          const rm = this.deps.resourceManager;
          if (!rm) throw new Error("资源管理器不可用");
          const resource = rm.registerExplicitResource(
            chat,
            {
              kind: action.kind || "",
              subtype: action.subtype || "",
              title: action.title || "",
              path: action.path || "",
              url: action.url || "",
              summary: action.summary || "",
              status: action.status || "",
              linkedTestId: action.linkedTestId || "",
              command: action.command || "",
              cwd: action.cwd || "",
              meta: action.meta && typeof action.meta === "object" ? action.meta : {},
            },
            {
              source: "agent",
              memberId: actor.id,
              memberLabel: actor.label,
              fallbackCwd: this.getEffectiveCwd(chat, actor),
            },
          );
          this._emitChatUpdated(chat);
          return {
            ...base,
            ok: true,
            label: `已登记资源 · ${resource.title || resource.kind}`,
            summary: resource.path || resource.url || resource.summary || resource.kind,
            resourceId: resource.id,
          };
        }

        case "start_preview_server": {
          const rm = this.deps.resourceManager;
          if (!rm) throw new Error("资源管理器不可用");
          const fallbackCwd = this.getEffectiveCwd(chat, actor);
          const mode =
            action.mode ||
            (action.port !== undefined && action.port !== "" ? "bind-port" : action.command ? "command" : "static");
          const server = await rm.startPreviewServer(chat, {
            cwd: action.cwd || fallbackCwd,
            command: action.command || "",
            mode,
            port: action.port !== undefined && action.port !== "" ? Number(action.port) : undefined,
            domain: action.domain || chat.previewDomain || "",
            label: action.label || "",
            forceUnsafe: Boolean(action.forceUnsafe),
            fallbackCwd,
          });
          this._emitChatUpdated(chat);
          return {
            ...base,
            ok: true,
            label: `已启动预览服务 · ${server.label || server.url || server.id}`,
            summary: server.url || server.localUrl || server.command || server.cwd || "",
            serverId: server.id,
          };
        }

        case "bind_preview_port": {
          const rm = this.deps.resourceManager;
          if (!rm) throw new Error("资源管理器不可用");
          const targetPort = Number(action.port);
          if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
            throw new Error(`bind_preview_port 需要有效本地端口 (1024-65535)，当前值: ${action.port}`);
          }
          const res = await this.startPreviewServer(chat.id, {
            mode: "bind-port",
            port: targetPort,
            domain: action.domain || chat.previewDomain || "",
            label: action.label || `本地端口 :${targetPort}`,
            cwd: action.cwd || this.getEffectiveCwd(chat, actor),
          });
          const server = res.server;
          return {
            ...base,
            ok: true,
            label: `已绑定端口 :${targetPort} → ${server.domain || server.url}`,
            summary: server.url || server.localUrl || `:${targetPort}`,
            serverId: server.id,
          };
        }

        case "prepare_mr_worktree": {
          const wtRes = await this.preparePeerMrWorktree(chat.id, {
            memberId: action.memberId || (actor.role === "mr_review" && actor.engine === "agy" ? actor.id : ""),
            mrUrl: action.mrUrl || action.url || "",
            repoId: action.repoId || "",
            mrId: action.mrId || "",
            repoName: action.repoName || "",
            sourceBranch: action.sourceBranch || action.branch || "",
            repoPath: action.repoPath || "",
            waitForDeps: action.waitForDeps !== false,
          });
          return {
            ...base,
            ok: true,
            label: `已就绪隔离 Worktree · ${wtRes.sourceBranch}${wtRes.headSha ? ` @ ${wtRes.headSha}` : ""}`,
            summary: wtRes.worktreePath,
            worktreePath: wtRes.worktreePath,
            headSha: wtRes.headSha,
          };
        }

        case "browser_open": {
          const targetUrl = String(action.url || "").trim();
          if (!targetUrl) throw new Error("browser_open 缺少 url");
          const wantsForeground =
            action.foreground === true || String(action.target || "").trim().toLowerCase() === "foreground";
          const target = wantsForeground ? "foreground" : "background";
          const tabId = String(action.tabId || "").trim();
          const newTab = action.newTab === true;
          const sameTab = action.sameTab === true;
          const reuseTab = action.reuseTab === true || sameTab;
          const bringToFront = wantsForeground ? true : action.bringToFront === true;
          if (this.deps.resourceManager?.registerExplicitResource) {
            try {
              this.deps.resourceManager.registerExplicitResource(
                chat,
                {
                  kind: "browser",
                  title: String(action.title || "").trim() || targetUrl.slice(0, 60),
                  url: targetUrl,
                  summary: wantsForeground ? "右侧浏览器页面" : "右侧浏览器页面（后台预热）",
                },
                {
                  source: "agent",
                  memberId: actor.id,
                  memberLabel: actor.label,
                  fallbackCwd: this.getEffectiveCwd(chat, actor),
                },
              );
              this._emitChatUpdated(chat);
            } catch {
              // Non-fatal
            }
          }
          let navigated = false;
          if (this.deps.browserBridge?.dispatchCommand) {
            if (
              typeof this.deps.ensureRemoteBrowserLockedUseLease === "function" &&
              this._getEffectivePermissionMode(chat, actor) !== "readonly"
            ) {
              try {
                await this.deps.ensureRemoteBrowserLockedUseLease(`Agent browser_open: ${chat.id}`);
              } catch {
                // Non-fatal
              }
            }
            try {
              await this.deps.browserBridge.dispatchCommand(chat.id, {
                action: "navigate",
                params: { url: targetUrl },
                target,
                ...(bringToFront ? { bringToFront: true } : {}),
                ...(tabId ? { tabId } : {}),
                ...(newTab ? { newTab: true } : {}),
                ...(reuseTab ? { reuseTab: true } : {}),
                ...(sameTab ? { sameTab: true } : {}),
                timeoutMs: Number(action.timeoutMs || 15000),
              });
              navigated = true;
            } catch {
              // Best-effort: ignore when no UI window is connected
            }
          }
          return {
            ...base,
            ok: true,
            label: navigated ? (wantsForeground ? "已在右侧浏览器打开" : "已在后台预热页面") : "已登记打开链接",
            summary: targetUrl.slice(0, 120),
          };
        }

        case "browser_watch": {
          if (!this.deps.browserWatcher?.createWatch) {
            throw new Error("浏览器实时监测引擎未就绪");
          }
          const { watch, replacedWatchId } = this.deps.browserWatcher.createWatch({
            ...action,
            chatId: chat.id,
            memberId: actor.id,
            memberLabel: actor.label,
          });
          const targetDesc = watch.tabId ? `${watch.target}/${watch.tabId}` : watch.target;
          return {
            ...base,
            ok: true,
            label: "已开启浏览器实时监测",
            summary: (watch.reason ? `${watch.reason}（${targetDesc}）` : `正在监测 ${targetDesc}，完成后自动继续`).slice(0, 160),
            watchId: watch.id,
            target: watch.target,
            tabId: watch.tabId,
            ...(replacedWatchId ? { replacedWatchId } : {}),
          };
        }

        case "browser_watch_cancel": {
          if (!this.deps.browserWatcher) {
            throw new Error("浏览器实时监测引擎未就绪");
          }
          const watchId = String(action.watchId || action.id || "").trim();
          const cancelReason = String(action.reason || "agent_cancel").trim() || "agent_cancel";
          if (watchId) {
            const existing = this.deps.browserWatcher.getWatch(watchId);
            if (existing && existing.chatId !== chat.id) {
              throw new Error("无权取消其他对话的浏览器监测任务");
            }
            const cancelled = existing ? this.deps.browserWatcher.cancelWatch(watchId, { reason: cancelReason }) : null;
            return {
              ...base,
              ok: true,
              label: cancelled ? "已取消浏览器实时监测" : "浏览器监测已不存在",
              summary: watchId,
              watchId,
              cancelled: Boolean(cancelled),
            };
          }
          const cancelledList = this.deps.browserWatcher.cancelWatchesForChat(chat.id, {
            memberId: actor.id,
            reason: cancelReason,
          });
          return {
            ...base,
            ok: true,
            label: cancelledList.length > 0 ? `已取消 ${cancelledList.length} 项浏览器实时监测` : "当前无活跃浏览器监测",
            summary: cancelledList.map((w) => w.id).join(", ").slice(0, 160),
            cancelledCount: cancelledList.length,
          };
        }

        case "lookup_chat": {
          const targetId = String(action.chatId || "").trim();
          const query = String(action.query || "").trim();

          if (targetId) {
            const target = this._getRawChat(targetId);
            const ctx = target
              ? this.getChatReferenceContext(targetId, {
                  query,
                  maxMessages: Number(action.maxMessages) || 16,
                  maxChars: Number(action.maxChars) || 5500,
                })
              : null;
            const followUpPrompt = formatChatLookupResultForPrompt({
              mode: "read",
              query,
              context: ctx,
            });
            queueLookupContinuation(followUpPrompt, "跨对话查阅结果", "lookup_chat");

            if (!target) {
              return {
                ...base,
                ok: false,
                continuationEnqueued: true,
                label: `未找到对话 ${targetId}`,
                summary: "已将查询结果回喂继续处理",
              };
            }
            const statusTag = target.status === "archived" ? "已归档" : "活跃";
            return {
              ...base,
              ok: true,
              continuationEnqueued: true,
              label: `已读取对话「${target.title}」`,
              summary: `${statusTag} · ${ctx?.messages?.length || 0}/${ctx?.totalMessages || 0} 条消息${query ? ` · 聚焦「${query}」` : ""}`,
            };
          }

          if (query) {
            const limit = Math.min(12, Math.max(1, Number(action.limit) || 8));
            const results = searchReferenceableChats({
              chats: this.state.chats,
              excludeChatId: chat.id,
              query,
              includeArchived: action.includeArchived !== false,
              limit,
            });
            const followUpPrompt = formatChatLookupResultForPrompt({
              mode: "search",
              query,
              results,
            });
            queueLookupContinuation(followUpPrompt, "跨对话查阅结果", "lookup_chat");
            return {
              ...base,
              ok: true,
              continuationEnqueued: true,
              label: `已检索跨对话「${query}」`,
              summary: `命中 ${results.length} 个对话`,
            };
          }

          throw new Error("lookup_chat 需要提供 query 或 chatId");
        }

        case "search_memory": {
          const store = this.deps.memoryStore;
          if (!store) throw new Error("长期记忆库未启用");
          const query = String(action.query || "").trim();
          const rawCfg = this.deps.getRawConfig?.() || {};
          const repoMap = rawCfg?.mrReview?.repoMap || {};
          const repoKey = action.repoKey || resolveChatRepoKey(chat, { member: actor, repoMap });
          const retrieved = retrieveMemories(store, {
            query,
            repoKey,
            role: action.role || actor.role,
            kinds: action.kind ? [action.kind] : null,
            scopeFilter: action.scope || "",
            maxItems: Math.min(10, Math.max(1, Number(action.limit) || 6)),
            maxWorkflowIndex: 0,
            minRelevanceScore: 0,
            includePending: Boolean(action.includePending),
          });
          if (retrieved.injectedIds.length > 0) {
            store.recordHits(retrieved.injectedIds);
          }
          const followUpPrompt = formatMemoryLookupResultForPrompt({
            mode: "search",
            query,
            results: retrieved.selected,
          });
          queueLookupContinuation(followUpPrompt, "长期记忆检索结果", "search_memory");
          return {
            ...base,
            ok: true,
            continuationEnqueued: true,
            label: `已检索长期记忆「${query || "全部"}」`,
            summary: `命中 ${retrieved.selected.length} 条记忆`,
          };
        }

        case "read_memory": {
          const store = this.deps.memoryStore;
          if (!store) throw new Error("长期记忆库未启用");
          const memoryId = String(action.memoryId || action.id || "").trim();
          if (!memoryId) throw new Error("read_memory 缺少 memoryId");
          const mem = store.getMemory(memoryId);
          if (mem) {
            store.recordHits([mem.id]);
            this._recordMemberInjectedMemoryIds(chat, this._runtimeKey(chat.id, actor.id), actor, [mem.id], { persist: true });
          }
          const followUpPrompt = formatMemoryLookupResultForPrompt({ mode: "read", memory: mem });
          queueLookupContinuation(followUpPrompt, "长期记忆详情", "read_memory");
          return {
            ...base, ok: Boolean(mem), continuationEnqueued: true,
            label: mem ? `已读取长期记忆「${mem.title}」` : `未找到记忆 ${memoryId}`,
            summary: mem ? `${mem.kind} · ${mem.scope === "repo" ? mem.repoKey : "全局"}` : "已通知角色继续",
          };
        }

        case "save_memory": {
          const store = this.deps.memoryStore;
          if (!store) throw new Error("长期记忆库未启用");
          const res = handleSaveMemoryWithDedupe({
            memoryStore: store, action, chat, actor, sourceEntry,
            memoryConfig: this._memoryConfig, rawConfig: this.deps.getRawConfig?.() || {},
          });
          if (res.memory?.id) {
            this._recordMemberInjectedMemoryIds(chat, this._runtimeKey(chat.id, actor.id), actor, [res.memory.id], { persist: true });
          }
          const scopeLabel = res.memory.scope === "repo" ? res.memory.repoKey : "全局";
          if (res.mode === "updated") {
            return { ...base, ok: true, label: `已更新长期记忆「${res.memory.title}」`, summary: `v${res.memory.version} · ${scopeLabel}`, memoryId: res.memory.id };
          }
          if (res.mode === "merged") {
            return { ...base, ok: true, label: `已融合更新同类记忆「${res.memory.title}」`, summary: `复用 ${res.matchedId} · v${res.memory.version} · ${scopeLabel}`, memoryId: res.memory.id, merged: true };
          }
          return {
            ...base, ok: true, label: `已沉淀长期记忆「${res.memory.title}」`,
            summary: `${res.memory.status === "pending" ? "待审核" : "已生效"} · ${res.memory.kind}${res.redactedCount ? ` · 已自动脱敏 ${res.redactedCount} 处` : ""}`,
            memoryId: res.memory.id,
          };
        }

        case "flag_memory": {
          const store = this.deps.memoryStore;
          if (!store) throw new Error("长期记忆库未启用");
          const memoryId = String(action.memoryId || action.id || "").trim();
          if (!memoryId) throw new Error("flag_memory 缺少 memoryId");
          const flagged = store.flagMemory(memoryId, {
            reason: action.reason || "执行中发现记忆可能已过时",
            chatId: chat.id,
            chatTitle: chat.title || "",
            memberLabel: actor.label,
          });
          if (!flagged) {
            return { ...base, ok: false, label: `未找到记忆 ${memoryId}`, summary: "忽略纠偏标记" };
          }
          return {
            ...base,
            ok: true,
            label: `已标记记忆待复审「${flagged.title}」`,
            summary: flagged.lastFlagReason || "已转为待审核",
            memoryId: flagged.id,
          };
        }

        case "ask_user_question":
        case "askUserQuestion":
        case "ask_question": {
          const created = this.createUserQuestion(chat.id, action, {
            memberId: actor.id,
            memberLabel: actor.label,
            memberRole: actor.role,
            source: "group_action",
            persist: true,
          });
          if (turnCtx) turnCtx.askedUserQuestion = true;
          const qCount = created.question.questions.length;
          return {
            ...base,
            type: "ask_user_question",
            ok: true,
            label: `已向用户发起询问（${qCount} 题）`,
            summary: summarizeAskUserQuestion(created.question),
            questionId: created.question.id,
            questionCount: qCount,
          };
        }

        default: {
          const execFn = findExecutablePluginGroupAction(this.pluginHost, type);
          if (execFn) {
            const pluginRes = await execFn(action, { chat, actor, sourceEntry, turnCtx, collabChats: this, bridge: this.deps.bridge, pluginHost: this.pluginHost, config: this.deps.getRawConfig?.() || {} });
            return { ...base, ok: pluginRes?.ok !== false, label: String(pluginRes?.label || `已执行插件动作 (${type})`), summary: String(pluginRes?.summary || ""), ...(pluginRes && typeof pluginRes === "object" ? pluginRes : {}) };
          }
          const unknownRes = buildUnknownActionResult(type, { role: actor.role, member: actor, pluginActionTypes: collectPluginGroupActionTypes(this.pluginHost) });
          this.logger.warn?.(`[collab] unknown group-action "${type}" from ${actor.label} (${chat.id}): suggested=${unknownRes.suggestedTypes.join(",") || "none"}`);
          return { ...base, ...unknownRes };
        }
      }
    } catch (err) {
      if (type === "create_automation") {
        const name = String(action?.name || "").trim().slice(0, 120);
        return { ...base, ok: false, label: name ? `创建定时任务「${name}」失败` : "创建定时任务失败", summary: err.message };
      }
      return { ...base, ok: false, label: `执行失败 (${type})`, summary: err.message };
    }
  }

  // MARK: - MR Gateway Bidirectional Integration

  _findPairedDev(chat, mrMember) {
    if (mrMember?.pairedDevMemberId) {
      const exact = chat.members.find((m) => m.id === mrMember.pairedDevMemberId && m.role === "dev");
      if (exact) return exact;
    }
    return chat.members.find((m) => m.role === "dev") || null;
  }

  _bindAssignedReviewerOnMember(mrMember, reviewer) {
    const uid = getReviewerId(reviewer);
    if (!mrMember?.mr || !uid) return false;
    const mr = mrMember.mr;
    const known = this.deps.mrGateway?.resolveReviewerSpec?.(uid) || null;
    const normalized = {
      ...(reviewer && typeof reviewer === "object" ? reviewer : {}),
      ...(known && typeof known === "object" ? known : {}),
      id: uid,
      name: known?.name || reviewer?.name || uid,
    };
    mr.reviewers = Array.isArray(mr.reviewers) ? mr.reviewers : this.deps.mrGateway?.buildReviewerOrder?.("") || [];
    let idx = mr.reviewers.findIndex((r) => getReviewerId(r) === uid);
    if (idx < 0) {
      mr.reviewers.unshift(normalized);
      idx = 0;
    } else if (mr.reviewers[idx].name !== normalized.name && normalized.name !== uid) {
      mr.reviewers[idx] = { ...mr.reviewers[idx], name: normalized.name };
    }
    const changed = !mr.currentReviewer || getReviewerId(mr.currentReviewer) !== uid;
    mr.reviewerIndex = idx;
    mr.currentReviewer = mr.reviewers[idx];
    mr.lastInboundSender = null;
    mr.triedReviewerIds = Array.isArray(mr.triedReviewerIds) ? mr.triedReviewerIds : [];
    if (!mr.triedReviewerIds.includes(uid)) mr.triedReviewerIds.push(uid);
    return changed;
  }

  _extractMrInboundSender(ev, { source = "", fallbackToDispatcher = false } = {}) {
    const mrGateway = this.deps.mrGateway;
    const replyTargetObj =
      ev?.replyTarget && typeof ev.replyTarget === "object" && !Array.isArray(ev.replyTarget) ? ev.replyTarget : null;
    const msgSenderId = firstNonEmpty(ev?.msg?.senderId);
    const msgSenderName = firstNonEmpty(ev?.msg?.senderName);
    const replyTargetId = getReviewerId(replyTargetObj);
    const replyTargetName = firstNonEmpty(replyTargetObj?.name, replyTargetObj?.senderName, replyTargetObj?.displayName);
    const mergedRaw =
      replyTargetObj || msgSenderId || msgSenderName
        ? {
            ...(replyTargetObj || {}),
            id: replyTargetId || msgSenderId,
            name: replyTargetName || msgSenderName,
          }
        : null;
    const fallbackSpec =
      fallbackToDispatcher && typeof mrGateway?.getDispatcherReviewerSpec === "function"
        ? mrGateway.getDispatcherReviewerSpec()
        : null;
    return normalizeInboundSender(mergedRaw, {
      fallbackSpec,
      resolveReviewerSpec:
        typeof mrGateway?.resolveReviewerSpec === "function" ? (id) => mrGateway.resolveReviewerSpec(id) : null,
      source,
      at: Date.now(),
    });
  }

  _normalizeMentionTarget(raw, mr, mrGateway) {
    if (!raw) return null;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      if (trimmed.toLowerCase() === "all") {
        return { isAll: true, id: "all", uid: "all", userId: "all", name: "所有人" };
      }
      const resolved = this._resolveMrControlReviewer(mr, mrGateway, trimmed);
      if (resolved) return resolved;
      return { id: "", uid: "", userId: "", name: trimmed };
    }
    if (typeof raw !== "object" || Array.isArray(raw)) return null;
    if (raw.isAll === true || String(getReviewerId(raw)).toLowerCase() === "all") {
      return {
        isAll: true,
        id: "all",
        uid: "all",
        userId: "all",
        name: firstNonEmpty(raw.name, raw.displayName, raw.senderName) || "所有人",
      };
    }
    const uid = getReviewerId(raw);
    const name = firstNonEmpty(raw.name, raw.displayName, raw.senderName);
    if (!uid && !name) return null;
    const known = uid
      ? this._resolveMrControlReviewer(mr, mrGateway, uid)
      : name
        ? this._resolveMrControlReviewer(mr, mrGateway, name)
        : null;
    const finalUid = uid || getReviewerId(known);
    const knownName = firstNonEmpty(known?.name);
    const finalName = name || (knownName && knownName !== finalUid ? knownName : "") || knownName || "";
    if (!finalUid && !finalName) return null;
    const out = {};
    copyCustomUserIdFields(out, known);
    copyCustomUserIdFields(out, raw);
    out.id = finalUid;
    out.uid = finalUid;
    out.userId = finalUid;
    out.name = finalName;
    return out;
  }

  _resolveMrControlReviewer(mr, mrGateway, preferredReviewer) {
    const pref = String(preferredReviewer || "").trim();
    if (!pref) return null;
    if (Array.isArray(mr.reviewers)) {
      const barePref = pref.replace(/·Agent$/i, "");
      const inList = mr.reviewers.find(
        (r) =>
          getReviewerId(r) === pref ||
          r.name === pref ||
          String(r.name || "").replace(/·Agent$/i, "") === barePref ||
          String(r.name || "").includes(pref),
      );
      if (inList) return { ...inList };
    }
    return mrGateway?.resolveReviewerSpec?.(pref) || null;
  }

  async _handleMessageToMrGateway(chat, mrMember, { text, fromLabel = "我", replyTo = null } = {}) {
    const clean = String(text || "").trim();
    if (!clean) return null;

    // Interpret simple control commands addressed directly to @MR评审
    if (/^(?:暂停|pause)$/i.test(clean)) {
      return this.mrControl(chat.id, mrMember.id, { action: "pause" });
    }
    if (/^(?:恢复|resume)$/i.test(clean)) {
      return this.mrControl(chat.id, mrMember.id, { action: "resume" });
    }
    if (/^(?:复查|查卡点|刷新|nudge)$/i.test(clean)) {
      return this.mrControl(chat.id, mrMember.id, { action: "nudge" });
    }
    if (/^(?:绑定评审人?|bind_reviewer)\s+(.+)$/i.test(clean)) {
      const m = clean.match(/^(?:绑定评审人?|bind_reviewer)\s+(.+)$/i);
      return this.mrControl(chat.id, mrMember.id, {
        action: "bind_reviewer",
        preferredReviewer: m?.[1]?.trim() || "",
        reason: `${fromLabel} 发起静默绑定`,
      });
    }
    if (/^(?:换人|改派|换评审|reassign)(?:\s+(.+))?$/i.test(clean)) {
      const m = clean.match(/^(?:换人|改派|换评审|reassign)(?:\s+(.+))?$/i);
      return this.mrControl(chat.id, mrMember.id, {
        action: "reassign",
        preferredReviewer: m?.[1]?.trim() || "",
        reason: `${fromLabel} 发起改派`,
      });
    }

    // Default: forward message to external review group (auto-mentions lastInboundSender / currentReviewer / dispatcher)
    return this.mrControl(chat.id, mrMember.id, {
      action: "send_group",
      text: clean,
      mentionReviewer: true,
      fromLabel,
      replyTo,
    });
  }

  async mrControl(
    chatId,
    memberId,
    {
      action = "nudge",
      text = "",
      preferredReviewer = "",
      reviewer = "",
      reason = "",
      mentionReviewer = true,
      mentionTarget = null,
      mentions = undefined,
      silent = false,
      fromLabel = "我",
      replyTo = null,
    } = {},
  ) {
    const chat = this._getRawChat(chatId);
    const member = chat?.members?.find((m) => m.id === memberId && m.role === "mr_review" && m.engine === "mr_gateway");
    if (!chat || !member || !member.mr) throw new Error(`找不到 MR 评审成员: ${chatId}/${memberId}`);
    const mrGateway = this.deps.mrGateway;
    if (!mrGateway) throw new Error("MR Gateway 不可用");
    const mr = member.mr;

    switch (action) {
      case "send_group": {
        const explicitMentions = Array.isArray(mentions) ? mentions.filter((m) => m && typeof m === "object") : [];
        const rawMentionTarget =
          mentionTarget ||
          (mentionReviewer && typeof mentionReviewer === "object" && !Array.isArray(mentionReviewer)
            ? mentionReviewer
            : null);
        const normalizedMentionTarget = this._normalizeMentionTarget(rawMentionTarget, mr, mrGateway);
        const hasInlineUidPlaceholder = /@\{(?:\d+|all)\}/i.test(String(text || ""));
        let resolvedTarget = null;
        let outgoingMentions = explicitMentions;
        if (mentionReviewer) {
          if (explicitMentions.length > 0 || hasInlineUidPlaceholder) {
            if (normalizedMentionTarget) {
              outgoingMentions = mergeMentionTargetIntoMentions(explicitMentions, normalizedMentionTarget);
            }
            resolvedTarget = null;
          } else if (normalizedMentionTarget) {
            resolvedTarget = normalizedMentionTarget;
          } else {
            const autoCandidates = [mr.lastInboundSender, mr.currentReviewer];
            if (
              !autoCandidates.some((c) => hasMentionTargetId(c)) &&
              typeof mrGateway.getDispatcherReviewerSpec === "function"
            ) {
              autoCandidates.push(mrGateway.getDispatcherReviewerSpec());
            }
            resolvedTarget = selectPreferredMentionCandidate(autoCandidates);
          }
        }
        const res = await mrGateway.sendGroupMessage({
          chatId: chat.id,
          memberId: member.id,
          groupSessionId: mr.groupSessionId,
          text,
          mentionReviewer: resolvedTarget,
          mentions: outgoingMentions,
          formatPlain: true,
        });
        if (res.ids?.length) {
          const set = new Set(mr.sentGroupMsgIds || []);
          for (const id of res.ids) set.add(String(id));
          mr.sentGroupMsgIds = [...set].slice(-100);
        }
        if (member.status === "paused" || member.status === "failed") {
          member.status = "reviewing";
          mr.lastError = "";
        }
        this._appendTimeline(chat, {
          kind: "member",
          sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
          subtitle: `已发往外部评审群${fromLabel !== "我" ? `（代 ${fromLabel}）` : ""}`,
          text: res.text,
          ...(replyTo ? { replyTo } : {}),
          meta: { mrId: mr.mrId, groupSessionId: res.groupSessionId, direction: "outbound" },
        });
        return { ok: true, text: res.text, summary: res.text.slice(0, 120), chat: this._formatChatForApi(chat) };
      }

      case "pause": {
        member.status = "paused";
        this._appendTimeline(chat, {
          kind: "system",
          sender: { memberId: "system", role: "system", label: member.label, roleTag: "MR 评审" },
          text: `已暂停 ${mr.repoName} !${mr.mrId} 的自动转发与自动合并（仍记录评审群消息）`,
          level: "warn",
        });
        return { ok: true, summary: "已暂停", chat: this._formatChatForApi(chat) };
      }

      case "resume": {
        member.status = "reviewing";
        mr.lastError = "";
        this._appendTimeline(chat, {
          kind: "system",
          sender: { memberId: "system", role: "system", label: member.label, roleTag: "MR 评审" },
          text: `已恢复 ${mr.repoName} !${mr.mrId} 的实时监听转发，立即复查评审卡点`,
        });
        void mrGateway.pollBinding({ chatId: chat.id, memberId: member.id, key: `mr_${mr.repoId}_${mr.mrId}`, status: member.status, ...mr }).catch(() => {});
        return { ok: true, summary: "已恢复", chat: this._formatChatForApi(chat) };
      }

      case "toggle_auto_merge": {
        mr.autoMerge = !mr.autoMerge;
        this._appendTimeline(chat, {
          kind: "system",
          sender: { memberId: "system", role: "system", label: member.label, roleTag: "MR 评审" },
          text: `${mr.repoName} !${mr.mrId} 自动合并已${mr.autoMerge ? "开启" : "关闭"}`,
        });
        return { ok: true, autoMerge: mr.autoMerge, summary: mr.autoMerge ? "已开启自动合并" : "已关闭自动合并", chat: this._formatChatForApi(chat) };
      }

      case "nudge": {
        const pollRes = await mrGateway.pollBinding({
          chatId: chat.id,
          memberId: member.id,
          key: `mr_${mr.repoId}_${mr.mrId}`,
          status: member.status,
          ...mr,
        });
        const cp = mr.checkpointsSummary;
        const summary = cp
          ? `卡点=${cp.allPass ? "全部通过" : "存在未通过项"}，已核准：${(cp.approvedUsers || []).join("、") || "无"}`
          : `MR 状态：${pollRes?.state || member.status}`;
        this._appendTimeline(chat, {
          kind: "system",
          sender: { memberId: "system", role: "system", label: member.label, roleTag: "MR 评审" },
          text: `已刷新 ${mr.repoName} !${mr.mrId} 评审状态：${summary}`,
        });
        return { ok: true, summary, chat: this._formatChatForApi(chat) };
      }

      case "bind_reviewer": {
        const targetPref = String(preferredReviewer || reviewer || "").trim();
        if (!targetPref) throw new Error("请指定要绑定的评审人（preferredReviewer）");
        const resolved = this._resolveMrControlReviewer(mr, mrGateway, targetPref);
        if (!resolved) throw new Error(`未找到候选评审人: ${targetPref}`);
        const prevName = mr.currentReviewer?.name || "待分派";
        this._bindAssignedReviewerOnMember(member, resolved);
        mr.lastInboundSender = null;
        this._appendTimeline(chat, {
          kind: "system",
          sender: { memberId: "system", role: "system", label: member.label, roleTag: "MR 评审" },
          text: `${reason || "静默绑定评审人"}：已将 ${mr.repoName} !${mr.mrId} 评审人从 ${prevName} 绑定为 @${mr.currentReviewer.name}（未发送评审群消息）`,
        });
        return {
          ok: true,
          reviewer: mr.currentReviewer,
          summary: `已静默绑定 @${mr.currentReviewer.name}`,
          chat: this._formatChatForApi(chat),
        };
      }

      case "reassign": {
        if (!Array.isArray(mr.reviewers) || mr.reviewers.length === 0) {
          mr.reviewers = mrGateway.buildReviewerOrder("");
        }
        const targetPref = String(preferredReviewer || reviewer || "").trim();
        const prevName = mr.currentReviewer?.name || "无";
        if (targetPref) {
          const resolved = this._resolveMrControlReviewer(mr, mrGateway, targetPref);
          if (!resolved) throw new Error(`未找到候选评审人: ${targetPref}`);
          this._bindAssignedReviewerOnMember(member, resolved);
        } else {
          if (mr.reviewers.length === 0) throw new Error("未配置候选评审 Agent");
          const nextIdx = ((mr.reviewerIndex || 0) + 1) % mr.reviewers.length;
          mr.reviewerIndex = nextIdx;
          mr.currentReviewer = mr.reviewers[nextIdx];
          mr.triedReviewerIds = Array.isArray(mr.triedReviewerIds) ? mr.triedReviewerIds : [];
          const nextReviewerId = getReviewerId(mr.currentReviewer);
          if (nextReviewerId && !mr.triedReviewerIds.includes(nextReviewerId)) {
            mr.triedReviewerIds.push(nextReviewerId);
          }
        }
        mr.lastInboundSender = null;

        this._appendTimeline(chat, {
          kind: "system",
          sender: { memberId: "system", role: "system", label: member.label, roleTag: "MR 评审" },
          text: `${reason || "切换评审人"}：从 ${prevName} 改派为 @${mr.currentReviewer.name}${silent ? "（静默更新，未发送评审群消息）" : ""}`,
        });
        if (silent) {
          return {
            ok: true,
            reviewer: mr.currentReviewer,
            summary: `已静默绑定 @${mr.currentReviewer.name}`,
            chat: this._formatChatForApi(chat),
          };
        }
        const body = `${mr.mrUrl} review 并核准`;
        await this.mrControl(chat.id, member.id, {
          action: "send_group",
          text: body,
          mentionReviewer: true,
          fromLabel: "改派调度",
        });
        return { ok: true, summary: `已改派 @${mr.currentReviewer.name}`, chat: this._formatChatForApi(chat) };
      }

      case "merge": {
        // Fallback manual direct merge from UI member drawer
        member.status = "merging";
        this._emitChatUpdated(chat);
        try {
          await mrGateway.mergeMr(mr.repoId, mr.mrId);
          await this._finalizeMrState(chat, member, "merged", "手动触发一键合并成功");
          return { ok: true, summary: "已合并", chat: this._formatChatForApi(chat) };
        } catch (err) {
          member.status = "reviewing";
          mr.lastError = `合并失败: ${err.message}`;
          this._appendTimeline(chat, {
            kind: "member",
            sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
            subtitle: "合并失败",
            text: `手动合并 ${mr.repoName} !${mr.mrId} 失败：${err.message}`,
            level: "error",
          });
          throw err;
        }
      }

      default:
        throw new Error(`不支持的 MR 操作: ${action}`);
    }
  }

  async _verifyAndFinalizeMrMerged(chat, mrMember, actorLabel = "研发", summary = "") {
    const mr = mrMember.mr;
    if (!mr) return;
    const mrGateway = this.deps.mrGateway;
    if (mrGateway) {
      const detail = await mrGateway.fetchMrDetail(mr.repoId, mr.mrId).catch(() => null);
      const st = String(detail?.state || detail?.status || "").toLowerCase();
      if (detail && st && st !== "merged") {
        // Not actually merged yet -> just refresh checkpoints
        const cp = await mrGateway.fetchMrCheckpoints(mr.repoId, mr.mrId).catch(() => null);
        if (cp) mr.checkpointsSummary = cp;
        this._emitChatUpdated(chat);
        return;
      }
    }
    await this._finalizeMrState(chat, mrMember, "merged", summary || `${actorLabel} 已完成合并`);
  }

  async _finalizeMrState(chat, mrMember, finalState, reasonText = "") {
    if (!mrMember?.mr) return;
    if (mrMember.status === "merged" || mrMember.status === "closed") return;
    const mr = mrMember.mr;
    mrMember.status = finalState;
    mr.lastError = "";

    // Cleanup owned worktree on paired dev (or chat)
    let cleaned = false;
    const dev = this._findPairedDev(chat, mrMember);
    if (dev?.ownedWorktree && dev.worktreePath && this.deps.worktreeManager) {
      const removedWtPath = dev.worktreePath;
      const removedRepoPath = dev.repoPath || "";
      cleaned = await this.deps.worktreeManager.cleanupWorktree({
        worktreePath: removedWtPath,
        repoPath: removedRepoPath,
        ownedWorktree: true,
        ownerKey: this._runtimeKey(chat.id, dev.id),
      });
      if (cleaned || !isExistingDir(removedWtPath, { bypassCache: true })) {
        this._clearWorktreeReferences(chat, removedWtPath, {
          targetMembers: [dev],
          fallbackRepoPath: removedRepoPath,
        });
      }
    }
    const otherActiveMrSameBranch = (chat.members || []).some(
      (m) =>
        m.id !== mrMember.id &&
        m.role === "mr_review" &&
        m.engine === "mr_gateway" &&
        ACTIVE_MR_STATUSES.has(m.status) &&
        m.mr?.sourceBranch &&
        m.mr.sourceBranch === mr.sourceBranch,
    );
    if (
      !cleaned &&
      !otherActiveMrSameBranch &&
      chat.worktree?.owned &&
      chat.worktree.worktreePath &&
      this.deps.worktreeManager
    ) {
      const matchesDevWt = Boolean(dev?.worktreePath && isSameNormalizedPath(chat.worktree.worktreePath, dev.worktreePath));
      const matchesMrBranch = Boolean(mr.sourceBranch && chat.worktree.branch === mr.sourceBranch);
      if (matchesDevWt || matchesMrBranch) {
        const removedWtPath = chat.worktree.worktreePath;
        const removedRepoPath = chat.worktree.repoPath || dev?.repoPath || "";
        cleaned = await this.deps.worktreeManager.cleanupWorktree({
          worktreePath: removedWtPath,
          repoPath: removedRepoPath,
          ownedWorktree: true,
          ownerKey: chat.id,
        });
        if (cleaned || !isExistingDir(removedWtPath, { bypassCache: true })) {
          this._clearWorktreeReferences(chat, removedWtPath, {
            targetMembers: dev ? [dev] : [],
            fallbackRepoPath: removedRepoPath,
          });
        }
      }
    }

    this._appendTimeline(
      chat,
      {
        kind: "system",
        sender: { memberId: mrMember.id, role: "mr_review", label: mrMember.label, roleTag: "MR 评审" },
        text:
          finalState === "merged"
            ? formatMrMergedSystemText(mr, { reasonText, cleaned })
            : `${mr.repoName} !${mr.mrId} 已关闭，结束监听${cleaned ? " · 已清理 worktree" : ""}`,
        level: finalState === "merged" ? "success" : "info",
      },
      { incrementUnread: true },
    );

    if (finalState === "merged") {
      this._scheduleMemoryDistill(chat, "mr_merged", { delayMs: 8000 });
    }

    if (finalState === "merged") {
      const shortReason = extractShortMrMergeReason(mr, reasonText);
      await this.deps.mrGateway?.notifyFinal?.({
        title: `MR !${mr.mrId} 已合入`,
        subtitle: chat.title || "",
        body: `${mr.repoName} !${mr.mrId} — ${mr.title}\n分支：${mr.sourceBranch} → ${mr.targetBranch}${shortReason ? ` · ${shortReason}` : ""}`,
        chatId: chat.id,
        itemId: `mr-merged-${mr.mrId}-${chat.id}`,
      });
    }
  }

  async _forwardMrApproved(chat, mrMember, { reason = "", checkpoints = null } = {}) {
    const mr = mrMember.mr;
    const dev = this._findPairedDev(chat, mrMember);
    const approvedStr = (checkpoints?.approvedUsers || []).join("、") || "已通过";
    const now = Date.now();
    mr.allPassNotifiedAt = now;

    if (mr.autoMerge && mrMember.status !== "paused") {
      const targetMention = dev
        ? [{ memberId: dev.id, role: dev.role, label: dev.label }]
        : [];
      const text =
        `${dev ? `@${dev.label} ` : ""}${mr.repoName} !${mr.mrId} 已核准且全部检查卡点通过（已核准：${approvedStr}；触发：${reason || "卡点通过"}）。\n` +
        `请核对分支无未推送修改后执行合并。`;

      const fwdEntry = this._appendTimeline(
        chat,
        {
          kind: "member",
          sender: { memberId: mrMember.id, role: "mr_review", label: mrMember.label, roleTag: "MR 评审" },
          subtitle: "核准通过 · 通知合并",
          text,
          mentions: targetMention,
          level: "success",
          meta: { mrId: mr.mrId, allPass: true },
        },
        { incrementUnread: true },
      );

      if (dev) {
        const mergePrompt = [
          `【PR/MR 核准通过 · 请执行合并】`,
          `PR/MR：${mr.repoName} !${mr.mrId} — ${mr.title}`,
          `repoId=${mr.repoId} | mrId=${mr.mrId} | 分支：${mr.sourceBranch} → ${mr.targetBranch}`,
          `已核准：${approvedStr}，全部合并卡点已通过（autoMerge=true）。`,
          `请先确认当前工作区没有遗漏未推送的本地修复提交，然后按对应代码托管平台工具执行合并操作。`,
          `合并成功后请在回复末尾附带 \`\`\`group-actions 中的 \`{"type":"mr_merged","target":"${mrMember.label}","summary":"..."}\` 完成收尾。`,
        ].join("\n");

        void this._enqueueMemberTurn(chat.id, dev.id, {
          triggerPrompt: mergePrompt,
          fromLabel: mrMember.label,
          ownerEntryId: fwdEntry.id,
          replyToForAnswer: {
            id: fwdEntry.id,
            author: mrMember.label,
            senderMemberId: mrMember.id,
            senderRole: "mr_review",
            snippet: text.slice(0, 140),
          },
          isAutoHandoff: false,
          mrContext: { mrMemberId: mrMember.id, skipRoundIncrement: true },
        }).catch((err) => {
          this.logger.error?.(`[collab] dev merge wake failed for ${chat.id}: ${err.message}`);
        });
      }
      return;
    }

    // autoMerge is off or paused -> inform group without waking dev automatically
    this._appendTimeline(
      chat,
      {
        kind: "member",
        sender: { memberId: mrMember.id, role: "mr_review", label: mrMember.label, roleTag: "MR 评审" },
        subtitle: "已核准待合并",
        text: `${mr.repoName} !${mr.mrId} 全部卡点已通过（已核准：${approvedStr}），当前自动合并已关闭，可在群内 @${dev?.label || "研发"} 合并或在右侧面板一键合并。`,
        level: "success",
      },
      { incrementUnread: true },
    );
    await this.deps.mrGateway?.notifyFinal?.({
      title: `MR !${mr.mrId} 已核准待合并`,
      subtitle: chat.title || "",
      body: `${mr.repoName} !${mr.mrId} — ${mr.title} 全部卡点通过，等待确认合并。`,
      chatId: chat.id,
      itemId: `mr-approved-${mr.mrId}-${chat.id}`,
    });
  }

  async _forwardMrFeedbackToDev(
    chat,
    mrMember,
    { source = "external_callback", reviewerName = "评审人", feedbackText = "", skipRoundIncrement = false } = {},
  ) {
    const mr = mrMember.mr;
    const dev = this._findPairedDev(chat, mrMember);
    const mod = chat.members.find((m) => m.role === "moderator");
    const targetMember = dev || mod;

    const candidateRound = skipRoundIncrement ? mr.round || 0 : (mr.round || 0) + 1;
    const candidateDeepAudit =
      !skipRoundIncrement && (candidateRound >= 3 || (mr.sameRootCauseStreak || 0) >= 2);
    const isPrecheck = source === "dispatcher_precheck";

    const fwdText = isPrecheck
      ? `${targetMember ? `@${targetMember.label} ` : ""}` +
        `收到前置检查反馈（${reviewerName} · ${mr.repoName} !${mr.mrId}）：\n${feedbackText}`
      : `${targetMember ? `@${targetMember.label} ` : ""}` +
        `收到评审反馈（${reviewerName} · ${mr.repoName} !${mr.mrId}）：\n${feedbackText}`;

    const fwdEntry = this._appendTimeline(
      chat,
      {
        kind: "member",
        sender: { memberId: mrMember.id, role: "mr_review", label: mrMember.label, roleTag: "MR 评审" },
        subtitle: isPrecheck ? `前置检查反馈 · ${reviewerName}` : `转发 ${reviewerName} 反馈`,
        text: fwdText,
        mentions: targetMember ? [{ memberId: targetMember.id, role: targetMember.role, label: targetMember.label }] : [],
        meta: { mrId: mr.mrId, source, reviewerName },
      },
      { incrementUnread: true },
    );

    if (mrMember.status === "paused") {
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: mrMember.label, roleTag: "MR 评审" },
        text: "该 MR 评审监听处于暂停状态，仅转发记录，未自动唤醒研发。",
      });
      return;
    }

    if (!targetMember) return;

    const deepBanner = candidateDeepAudit
      ? [
          `⚠️【深度全局根因复盘模式 | 第 ${candidateRound} 轮】禁止局部打补丁！`,
          "请先评估阻塞项是否属可接受极窄边界 case（若是则跳过改代码，直接通知 MR评审 回复对方确认接受边界并请核准）；若确属必须修复的真实缺陷，请全局盘点状态机不变量与全调用入口一次性根治。",
          "",
        ].join("\n")
      : "";

    const hasAssignedReviewer = Boolean(mr.currentReviewer?.name || getReviewerId(mr.currentReviewer));
    const autoDispatchHint = /(?:自动派发|自动进入评审|后续巡检会自动|暂未派发)/i.test(feedbackText);

    const devPrompt = isPrecheck
      ? [
          `【${mrMember.label} 转发前置检查/前置门控反馈 | 来源=${source} | 通知方=${reviewerName}】`,
          `MR：${mr.repoName} !${mr.mrId} — ${mr.title} (${mr.mrUrl})`,
          `repoId=${mr.repoId} | mrId=${mr.mrId} | 分支：${mr.sourceBranch} → ${mr.targetBranch} | 当前评审人：${hasAssignedReviewer ? mr.currentReviewer.name || getReviewerId(mr.currentReviewer) : "暂未分配"}`,
          mr.note ? `交接说明：${mr.note}` : "",
          `最新评审卡点：${JSON.stringify(mr.checkpointsSummary || {})}`,
          "",
          `前置检查反馈原文：\n${feedbackText}`,
          "",
          `这是一条前置门控/前置检查阻塞通知（可能尚未派发正式评审人）。请先通过代码托管平台 CLI/API 核查真实评论与检查项状态：`,
          `- 对待确认（status=3）的智能 CR 评论，纯风格/可读性类直接忽略清零，真实逻辑缺陷按推前质量门禁修复、\`git push origin HEAD:${mr.sourceBranch}\` 并标记已解决；`,
          `- 若存在合并冲突、未解决讨论或 CI/流水线前置失败，一并修复并推送。`,
          !hasAssignedReviewer
            ? autoDispatchHint
              ? `当前尚未分配正式评审人，且原消息提示清零后巡检会自动派发：处理完成后直接在本协作群汇报清零/修复结果即可，无需向不存在的评审人发送「请复审核准」；仅在确需向外部评审群同步说明时，再通过 \`group-actions\` 中的 \`handoff\` 让「${mrMember.label}」代发（网关会自动 @ 本次通知方，正文写纯文本，不要手写裸 \`@{uid}\`）。`
              : `当前尚未分配正式评审人：处理完成后直接在本协作群汇报清零/修复结果即可（无需向不存在的评审人发送「请复审核准」；仅在确需向外部评审群同步时，通过 \`group-actions\` 中的 \`handoff\` 让「${mrMember.label}」代发，网关会自动 @ 本次通知方，正文不要手写裸 \`@{uid}\`）。`
            : `处理完成后，请按需通过 \`group-actions\` 中的 \`{"type":"handoff","target":"${mrMember.label}","message":"!${mr.mrId} 已清零前置检查项/完成修复，请继续评审或复审核准"}\` 让「${mrMember.label}」代发干净纯文本到外部评审群（网关会自动 @ 对应反馈方/评审人，不要手写裸 \`@{uid}\`；如需指定其他 @ 对象请使用 \`mr_control\` 的 \`mentions\` 数组）。`,
        ]
          .filter(Boolean)
          .join("\n")
      : [
          deepBanner,
          `【${mrMember.label} 转发评审结果 | 来源=${source} | 评审人=${reviewerName}】`,
          `MR：${mr.repoName} !${mr.mrId} — ${mr.title} (${mr.mrUrl})`,
          `repoId=${mr.repoId} | mrId=${mr.mrId} | 分支：${mr.sourceBranch} → ${mr.targetBranch}`,
          mr.note ? `交接说明：${mr.note}` : "",
          `最新评审卡点：${JSON.stringify(mr.checkpointsSummary || {})}`,
          "",
          `评审反馈原文：\n${feedbackText}`,
          "",
          `请按工程纪律处理（核查评审评论与待确认项、先做边界 case 评估，必要时修复并 \`git push origin HEAD:${mr.sourceBranch}\` 且解决评论）。`,
          `处理完毕后，请用 \`group-actions\` 中的 \`{"type":"handoff","target":"${mrMember.label}","message":"!${mr.mrId} 已修复...，请复审核准"}\` 让「${mrMember.label}」代发干净纯文本到外部评审群（网关会自动 @ 对应反馈方/评审人，不要手写裸 \`@{uid}\`；如需指定其他 @ 对象请使用 \`mr_control\` 的 \`mentions\` 数组）。`,
        ]
          .filter(Boolean)
          .join("\n");

    void this._enqueueMemberTurn(chat.id, targetMember.id, {
      triggerPrompt: devPrompt,
      fromLabel: mrMember.label,
      ownerEntryId: fwdEntry.id,
      replyToForAnswer: {
        id: fwdEntry.id,
        author: mrMember.label,
        senderMemberId: mrMember.id,
        senderRole: "mr_review",
        snippet: fwdText.slice(0, 140),
      },
      isAutoHandoff: false,
      mrContext: {
        mrMemberId: mrMember.id,
        candidateRound,
        candidateDeepAudit,
        skipRoundIncrement,
      },
    }).catch((err) => {
      this.logger.error?.(`[collab] wake dev on MR feedback failed (${chat.id}): ${err.message}`);
    });
  }

  _pathMatchesRepoName(filePath, repoNameLower) {
    const normalized = String(filePath || "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
    if (!normalized || !repoNameLower) return false;
    const base = path.posix.basename(normalized);
    if (base === repoNameLower || base.startsWith(`${repoNameLower}-`)) return true;
    return normalized.includes(`/${repoNameLower}/`) || normalized.endsWith(`/${repoNameLower}`);
  }

  _collectMatchableChatTexts(chat, { limit = 50, memberId = "" } = {}) {
    const matchRoles = new Set(["dev", "moderator", "qa", "owner"]);
    const entries = (chat?.timeline || []).filter((e) => {
      if (!e || !String(e.text || "").trim()) return false;
      if (memberId) {
        return e.sender?.memberId === memberId;
      }
      if (e.kind === "system") {
        return e.sender?.label === "上下文压缩" || String(e.text || "").includes("上下文压缩");
      }
      return e.kind === "owner" || matchRoles.has(e.sender?.role);
    });
    const texts = entries.slice(-limit).map((e) => String(e.text || ""));
    for (const m of chat?.members || []) {
      if (memberId && m.id !== memberId) continue;
      if (!memberId && !matchRoles.has(m.role)) continue;
      if (typeof m.compactedSummary === "string" && m.compactedSummary.trim()) {
        texts.push(m.compactedSummary);
      }
    }
    return texts;
  }

  _textMatchesExactMr(text, { rawUrl = "", mrId = "", repoId = "", repoNameLower = "", chatMatchesRepo = false } = {}) {
    const t = String(text || "");
    if (!t) return false;
    if (rawUrl && t.includes(rawUrl)) return true;
    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (mrId && repoId) {
      if (new RegExp(`\\bmrId=${esc(mrId)}\\b`, "i").test(t) && new RegExp(`\\brepoId=${esc(repoId)}\\b`, "i").test(t)) {
        return true;
      }
    }
    if (mrId) {
      const repoOk = !repoNameLower || chatMatchesRepo || t.toLowerCase().includes(repoNameLower);
      if (repoOk && new RegExp(`(?:merge_requests|pull)/${esc(mrId)}(?![0-9])`, "i").test(t)) {
        return true;
      }
      if (repoOk && new RegExp(`(?<![A-Za-z0-9_])!${esc(mrId)}(?![0-9])`).test(t)) {
        return true;
      }
    }
    return false;
  }

  _textMatchesSpecificBranch(text, sourceBranch) {
    const t = String(text || "");
    const branch = String(sourceBranch || "").trim();
    if (!t || !branch) return false;
    const esc = branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![A-Za-z0-9_/-])${esc}(?![A-Za-z0-9_/-])`).test(t);
  }

  _chatMatchesRepoName(chat, repoNameLower, texts = []) {
    if (!repoNameLower) return true;
    const pathsToCheck = [
      chat?.defaultCwd,
      chat?.worktree?.repoPath,
      chat?.worktree?.worktreePath,
      ...(chat?.members || []).flatMap((m) => [m.repoPath, m.worktreePath, m.cwd]),
    ].filter(Boolean);
    if (pathsToCheck.some((p) => this._pathMatchesRepoName(p, repoNameLower))) {
      return true;
    }
    if (String(chat?.title || "").toLowerCase().includes(repoNameLower)) return true;
    if (String(chat?.workspaceName || "").toLowerCase().includes(repoNameLower)) return true;
    return texts.some((t) => String(t || "").toLowerCase().includes(repoNameLower));
  }

  _selectPreferredDevForMr(chat, { parsed = {}, repoName = "", sourceBranch = "" } = {}) {
    const devs = (chat?.members || []).filter((m) => m.role === "dev");
    if (devs.length === 0) return null;
    if (devs.length === 1) return devs[0];

    const repoNameLower = String(repoName || parsed?.repoName || "").trim().toLowerCase();
    const branch = String(sourceBranch || "").trim();
    const genericBranches = new Set(["main", "master", "develop", "dev", "release"]);
    const isSpecificBranch = Boolean(branch) && !genericBranches.has(branch.toLowerCase());
    const mrId = String(parsed?.mrId || "").trim();
    const repoId = String(parsed?.repoId || "").trim();
    const rawUrl = String(parsed?.rawUrl || "").trim();

    const devProfiles = devs.map((dev) => {
      const texts = this._collectMatchableChatTexts(chat, { limit: 50, memberId: dev.id });
      const repoMatched = repoNameLower
        ? [dev.repoPath, dev.worktreePath, dev.cwd].some((p) => this._pathMatchesRepoName(p, repoNameLower))
        : false;
      const exactMrMatched = texts.some((t) =>
        this._textMatchesExactMr(t, { rawUrl, mrId, repoId, repoNameLower, chatMatchesRepo: repoMatched }),
      );
      const branchMatched = isSpecificBranch && texts.some((t) => this._textMatchesSpecificBranch(t, branch));
      return { dev, exactMrMatched, branchMatched, repoMatched };
    });

    return (
      devProfiles.find((p) => p.exactMrMatched)?.dev ||
      devProfiles.find((p) => p.branchMatched)?.dev ||
      devProfiles.find((p) => p.repoMatched)?.dev ||
      devs[0]
    );
  }

  findMatchingMrChat(input = {}) {
    const parsed = parseGenericReviewInput(input, this.pluginHost);
    const mrId = String(parsed.mrId || input.mrId || "").trim();
    const repoId = String(parsed.repoId || input.repoId || "").trim();
    const rawUrl = String(parsed.rawUrl || input.mrUrl || input.url || "").trim();
    const repoName = String(parsed.repoName || input.repoName || "").trim();
    const repoNameLower = repoName.toLowerCase();
    const sourceBranch = String(
      input.sourceBranch || input.prefetchedDetail?.sourceBranch || input.prefetchedDetail?.source_branch || "",
    ).trim();
    const genericBranches = new Set(["main", "master", "develop", "dev", "release"]);
    const isSpecificBranch = Boolean(sourceBranch) && !genericBranches.has(sourceBranch.toLowerCase());

    if (!mrId && !rawUrl && !isSpecificBranch) return null;

    const activeChats = (this.state.chats || [])
      .filter((c) => c && c.status !== "archived")
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

    const candidates = [];
    for (const c of activeChats) {
      // Skip chats that explicitly host a peer_review member for this exact MR
      if (
        mrId &&
        (c.members || []).some(
          (m) =>
            m.role === "mr_review" &&
            m.mrReviewMode === "peer_review" &&
            String(m.peerMr?.mrId || "") === mrId &&
            (!repoId || !m.peerMr?.repoId || String(m.peerMr.repoId) === repoId),
        )
      ) {
        continue;
      }
      const texts = this._collectMatchableChatTexts(c, { limit: 50 });
      const repoMatched = this._chatMatchesRepoName(c, repoNameLower, texts);
      candidates.push({ chat: c, texts, repoMatched });
    }

    // Priority 1: Exact MR ref match (rawUrl, mrId+repoId, merge_requests/X, or !X with repo match)
    if (mrId || rawUrl) {
      for (const item of candidates) {
        const matchOpts = { rawUrl, mrId, repoId, repoNameLower, chatMatchesRepo: item.repoMatched };
        if (
          this._textMatchesExactMr(item.chat.title, matchOpts) ||
          item.texts.some((t) => this._textMatchesExactMr(t, matchOpts))
        ) {
          return item.chat;
        }
      }
    }

    // Priority 2: Specific sourceBranch match in same repo (worktree.branch or recent message mention)
    if (isSpecificBranch) {
      for (const item of candidates) {
        if (repoNameLower && !item.repoMatched) continue;
        if (String(item.chat.worktree?.branch || "").trim() === sourceBranch) {
          return item.chat;
        }
        if (
          this._textMatchesSpecificBranch(item.chat.title, sourceBranch) ||
          item.texts.some((t) => this._textMatchesSpecificBranch(t, sourceBranch))
        ) {
          return item.chat;
        }
      }
    }

    return null;
  }

  /**
   * Smart attach or auto-create a collaboration chat for an external PR/MR
   * (used by both review dispatcher auto-attach and POST /api/mr-reviews).
   */
  async attachOrCreateMrChat(input = {}) {
    const parsed = parseGenericReviewInput(input, this.pluginHost);
    if (!parsed.repoId || !parsed.mrId) {
      throw new Error("请提供有效的 MR URL（含 mrId 和 repoId）或 repoId 与 mrId");
    }

    // 1. Explicit target chatId specified
    if (input.chatId) {
      const targetChat = this._getRawChat(input.chatId);
      if (!targetChat) throw new Error(`指定的协作对话不存在: ${input.chatId}`);
      const res = await this.inviteMember(targetChat.id, { role: "mr_review", ...input }, { invitedBy: "移交调度" });
      return { chat: res.chat, member: res.member, existed: Boolean(res.existed) };
    }

    // 2. Existing active chat already bound to this (repoId, mrId)
    for (const c of this.state.chats) {
      if (c.status === "archived") continue;
      const hit = c.members.find(
        (m) =>
          m.role === "mr_review" &&
          String(m.mr?.repoId) === String(parsed.repoId) &&
          String(m.mr?.mrId) === String(parsed.mrId) &&
          (ACTIVE_MR_STATUSES.has(m.status) || m.status === "paused"),
      );
      if (hit) {
        if ((input.preferredReviewer || input.assignedReviewer) && !hit.mr.currentReviewer) {
          const spec =
            (input.preferredReviewer ? this.deps.mrGateway?.resolveReviewerSpec?.(input.preferredReviewer) : null) ||
            input.assignedReviewer ||
            null;
          if (spec) this._bindAssignedReviewerOnMember(hit, spec);
        }
        if (input.lastInboundSender !== undefined) {
          hit.mr.lastInboundSender = normalizeInboundSender(input.lastInboundSender);
        }
        if (input.autoMerge !== undefined) hit.mr.autoMerge = Boolean(input.autoMerge);
        if (input.note && !String(hit.mr.note || "").includes(String(input.note))) {
          hit.mr.note = hit.mr.note ? `${hit.mr.note}\n${input.note}` : String(input.note);
        }
        this._emitChatUpdated(c);
        return { chat: this._formatChatForApi(c), member: this._formatMemberForApi(c, hit), existed: true };
      }
    }

    // 3. Smart association: match active collaboration chat by exact MR ref or specific sourceBranch
    const matchedChat = this.findMatchingMrChat({
      ...input,
      mrUrl: parsed.rawUrl || input.mrUrl || "",
      repoId: parsed.repoId,
      mrId: parsed.mrId,
      repoName: parsed.repoName || input.repoName || "",
    });
    if (matchedChat) {
      const preferredDev = !input.pairedDevMemberId
        ? this._selectPreferredDevForMr(matchedChat, {
            parsed,
            repoName: parsed.repoName || input.repoName || "",
            sourceBranch:
              input.sourceBranch || input.prefetchedDetail?.sourceBranch || input.prefetchedDetail?.source_branch || "",
          })
        : null;
      const res = await this.inviteMember(
        matchedChat.id,
        {
          role: "mr_review",
          ...input,
          ...(preferredDev ? { pairedDevMemberId: preferredDev.id } : {}),
        },
        { invitedBy: "自动关联" },
      );
      return { chat: res.chat, member: res.member, existed: Boolean(res.existed), attachedExistingChat: true };
    }

    // 4. Auto-create a brand new collaboration chat for this external MR (with 主管理 + MR评审 + lazy 研发)
    const repoLabel = parsed.repoName || input.repoName || "MR";
    const titleSuffix = input.title ? ` · ${input.title}` : "";
    const resolvedCwd =
      input.worktreePath ||
      input.repoPath ||
      this.deps.worktreeManager?.resolveLocalRepoPath?.(repoLabel, "") ||
      "";

    const createdChat = this.createChat({
      title: `${repoLabel} !${parsed.mrId}${titleSuffix}`,
      defaultCwd: resolvedCwd,
    });
    const res = await this.inviteMember(
      createdChat.id,
      { role: "mr_review", ensureDev: true, ...input },
      { invitedBy: input.assignedByDispatcher ? "调度器自动接管" : "MR 移交" },
    );
    return { chat: res.chat, member: res.member, existed: false, createdNewChat: true };
  }

  async _handleMrGatewayEvent(ev) {
    if (!ev) return;

    if (ev.type === "own_echo_captured") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (chat && member?.mr && ev.msgIds?.length) {
        const set = new Set(member.mr.sentGroupMsgIds || []);
        for (const id of ev.msgIds) set.add(String(id));
        member.mr.sentGroupMsgIds = [...set].slice(-100);
        this._persistChat(chat);
      }
      return;
    }

    if (ev.type === "owner_group_msg") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (chat && member) {
        this._appendTimeline(chat, {
          kind: "system",
          sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
          text: `同步评审群本人发言（${ev.msg?.senderName || "我"}）：${String(ev.msg?.text || "")}`,
        });
      }
      return;
    }

    if (ev.type === "group_comment") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (chat && member) {
        this._appendTimeline(chat, {
          kind: "member",
          sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
          subtitle: `评审群动态 · ${ev.msg?.senderName || "成员"}`,
          text: String(ev.msg?.text || ""),
        });
      }
      return;
    }

    if (ev.type === "dispatcher_precheck") {
      const inboundSender = this._extractMrInboundSender(ev, {
        source: "dispatcher_precheck",
        fallbackToDispatcher: true,
      });
      const reviewerName = String(
        inboundSender?.name || ev.msg?.senderName || this.deps.mrGateway?.config?.dispatcherBotName || "调度器",
      ).trim();
      const feedbackText = String(ev.msg?.text || ev.msg?.cleanText || "").trim();

      if (ev.existing) {
        const chat = this._getRawChat(ev.chatId);
        const member = chat?.members?.find((m) => m.id === ev.memberId);
        if (!chat || !member?.mr) return;
        if (inboundSender) {
          member.mr.lastInboundSender = inboundSender;
        }
        if (ev.dedupIds?.length) {
          const set = new Set(member.mr.sentGroupMsgIds || []);
          for (const id of ev.dedupIds) set.add(String(id));
          member.mr.sentGroupMsgIds = [...set].slice(-100);
        }
        if (ev.msg?.sessionId && (!member.mr.groupSessionId || String(ev.msg.sessionId).startsWith("4_"))) {
          member.mr.groupSessionId = String(ev.msg.sessionId);
        }
        this._persistChat(chat);
        await this._forwardMrFeedbackToDev(chat, member, {
          source: "dispatcher_precheck",
          reviewerName,
          feedbackText,
          skipRoundIncrement: true,
        });
        return;
      }

      const pre = ev.precheck || {};
      const detail = ev.prefetchedDetail || ev.detail || null;
      try {
        const attached = await this.attachOrCreateMrChat({
          mrUrl: pre.mrUrl || "",
          repoId: pre.repoId || "",
          mrId: pre.mrId || "",
          repoName: pre.repoName || detail?.repoName || detail?.projectName || "",
          title: pre.title || detail?.title || detail?.name || "",
          sourceBranch: pre.sourceBranch || detail?.sourceBranch || detail?.source_branch || "",
          targetBranch: pre.targetBranch || detail?.targetBranch || detail?.target_branch || "",
          groupSessionId: ev.msg?.sessionId || "",
          assignedReviewer: null,
          lastInboundSender: inboundSender,
          requestInitialReview: false,
          assignedByDispatcher: true,
          initialDispatchMsgIds: ev.dedupIds || [],
          prefetchedDetail: detail,
          skipInitialHygiene: true,
        });
        const rawChat = this._getRawChat(attached?.chat?.id);
        const rawMember = rawChat?.members?.find((m) => m.id === attached?.member?.id);
        if (rawChat && rawMember?.mr) {
          if (inboundSender) {
            rawMember.mr.lastInboundSender = inboundSender;
          }
          if (ev.dedupIds?.length) {
            const set = new Set(rawMember.mr.sentGroupMsgIds || []);
            for (const id of ev.dedupIds) set.add(String(id));
            rawMember.mr.sentGroupMsgIds = [...set].slice(-100);
          }
          if (ev.msg?.sessionId && !rawMember.mr.groupSessionId) {
            rawMember.mr.groupSessionId = String(ev.msg.sessionId);
          }
          this._persistChat(rawChat);
          await this._forwardMrFeedbackToDev(rawChat, rawMember, {
            source: "dispatcher_precheck",
            reviewerName,
            feedbackText,
            skipRoundIncrement: true,
          });
        }
      } catch (err) {
        this.logger.error?.(`[collab] dispatcher precheck attach failed for ${ev.mrKey || ""}: ${err.message}`);
      }
      return;
    }

    if (ev.type === "dispatcher_assignment") {
      if (ev.existing) {
        const chat = this._getRawChat(ev.chatId);
        const member = chat?.members?.find((m) => m.id === ev.memberId);
        if (!chat || !member?.mr) return;
        if (ev.dispatch?.assignedReviewer) {
          this._bindAssignedReviewerOnMember(member, ev.dispatch.assignedReviewer);
        }
        member.mr.lastInboundSender = null;
        if (ev.dedupIds?.length) {
          const set = new Set(member.mr.sentGroupMsgIds || []);
          for (const id of ev.dedupIds) set.add(String(id));
          member.mr.sentGroupMsgIds = [...set].slice(-100);
        }
        this._appendTimeline(chat, {
          kind: "member",
          sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
          subtitle: "评审已自动分配",
          text:
            (ev.dispatch?.assignedReviewer ? `已分配给 @${ev.dispatch.assignedReviewer.name} 评审：\n` : "") +
            String(ev.msg?.text || ""),
        });
        return;
      }

      // Brand-new own MR auto-assigned by dispatcher -> smart attach or auto-create collaboration chat!
      try {
        await this.attachOrCreateMrChat({
          mrUrl: ev.dispatch.mrUrl,
          repoId: ev.dispatch.repoId,
          mrId: ev.dispatch.mrId,
          repoName: ev.dispatch.repoName,
          title: ev.dispatch.title,
          sourceBranch: ev.dispatch.sourceBranch,
          targetBranch: ev.dispatch.targetBranch,
          groupSessionId: ev.msg.sessionId,
          preferredReviewer: getReviewerId(ev.dispatch.assignedReviewer),
          assignedReviewer: ev.dispatch.assignedReviewer || null,
          lastInboundSender: null,
          requestInitialReview: false,
          assignedByDispatcher: true,
          initialDispatchMsgIds: ev.dedupIds || [],
          initialDispatchText: ev.msg.text,
          prefetchedDetail: ev.prefetchedDetail || ev.detail || null,
        });
      } catch (err) {
        this.logger.error?.(`[collab] dispatcher auto-attach failed for ${ev.mrKey}: ${err.message}`);
      }
      return;
    }

    if (ev.type === "reviewer_ack") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (!chat || !member) return;
      if (ev.resolvedReviewer) this._bindAssignedReviewerOnMember(member, ev.resolvedReviewer);
      if (ev.dedupIds?.length && member.mr) {
        const set = new Set(member.mr.sentGroupMsgIds || []);
        for (const id of ev.dedupIds) set.add(String(id));
        member.mr.sentGroupMsgIds = [...set].slice(-100);
      }
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
        text: `收到评审人 ${ev.resolvedReviewer?.name || ev.msg?.senderName || "Reviewer"} 确认（不唤醒研发）：${String(ev.msg?.text || "").slice(0, 140)}`,
      });
      return;
    }

    if (ev.type === "reviewer_offline") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (!chat || !member?.mr) return;
      const mr = member.mr;
      this._appendTimeline(chat, {
        kind: "member",
        sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
        subtitle: `评审人离线/未受理 · ${ev.msg?.senderName || ""}`,
        text: String(ev.msg?.text || ""),
        level: "warn",
      });
      if (!ACTIVE_MR_STATUSES.has(member.status)) return;

      const senderId = String(ev.msg?.senderId || "");
      mr.triedReviewerIds = Array.isArray(mr.triedReviewerIds) ? mr.triedReviewerIds : [];
      if (senderId && !mr.triedReviewerIds.includes(senderId)) mr.triedReviewerIds.push(senderId);

      const nextCandidate = (mr.reviewers || []).find((r) => !mr.triedReviewerIds.includes(getReviewerId(r)));
      if (!nextCandidate) {
        member.status = "failed";
        mr.lastError = "全部候选评审 Agent 均离线或未受理";
        this._appendTimeline(
          chat,
          {
            kind: "member",
            sender: { memberId: member.id, role: "mr_review", label: member.label, roleTag: "MR 评审" },
            subtitle: "全部候选离线",
            text: "所有候选评审 Agent 均已尝试且离线/未受理，已停止自动改派；请在右侧成员面板手动改派或恢复。",
            level: "error",
          },
          { incrementUnread: true },
        );
        await this.deps.mrGateway?.notifyFinal?.({
          title: `MR !${mr.mrId} 无在线评审 Agent`,
          subtitle: chat.title || "",
          body: `${mr.repoName} !${mr.mrId} 全部候选评审 Agent 均离线，请稍后手动改派。`,
          chatId: chat.id,
          itemId: `mr-no-reviewer-${mr.mrId}-${chat.id}`,
        });
        return;
      }

      await this.mrControl(chat.id, member.id, {
        action: "reassign",
        preferredReviewer: getReviewerId(nextCandidate),
        reason: `${ev.msg?.senderName || "原评审 Agent"} 离线/未受理，自动改派`,
      }).catch((err) => {
        this.logger.error?.(`[collab] auto-reassign failed: ${err.message}`);
      });
      return;
    }

    if (ev.type === "reviewer_feedback") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (!chat || !member?.mr) return;
      if (ev.resolvedReviewer) this._bindAssignedReviewerOnMember(member, ev.resolvedReviewer);
      const inboundSender = this._extractMrInboundSender(ev, {
        source: "reviewer_feedback",
        fallbackToDispatcher: false,
      });
      if (inboundSender) {
        member.mr.lastInboundSender = inboundSender;
        this._persistChat(chat);
      }
      if (ev.dedupIds?.length && member.mr) {
        const set = new Set(member.mr.sentGroupMsgIds || []);
        for (const id of ev.dedupIds) set.add(String(id));
        member.mr.sentGroupMsgIds = [...set].slice(-100);
      }

      // Fast live review state & checkpoint verification before waking dev!
      const mr = member.mr;
      const mrGateway = this.deps.mrGateway;
      if (mrGateway) {
        const detail = await mrGateway.fetchMrDetail(mr.repoId, mr.mrId).catch(() => ({}));
        const mrState = String(detail.state || detail.status || "").toLowerCase();
        if (mrState === "merged" || mrState === "closed") {
          await this._finalizeMrState(chat, member, mrState, `代码平台确认已 ${mrState}`);
          return;
        }
        const checkpoints = await mrGateway.fetchMrCheckpoints(mr.repoId, mr.mrId).catch(() => null);
        if (checkpoints) {
          mr.checkpointsSummary = checkpoints;
          this._emitChatUpdated(chat);
          if (checkpoints.allPass) {
            await this._forwardMrApproved(chat, member, {
              reason: `${ev.msg?.senderName || "评审人"} 核准且全部卡点通过`,
              checkpoints,
            });
            return;
          }
        }
      }

      await this._forwardMrFeedbackToDev(chat, member, {
        source: "external_callback",
        reviewerName: ev.msg?.senderName || mr.currentReviewer?.name || "评审 Agent",
        feedbackText: String(ev.msg?.text || ""),
      });
      return;
    }

    if (ev.type === "poll_state_changed") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (chat && member) {
        await this._finalizeMrState(chat, member, ev.state, `定时巡检检测到状态变为 ${ev.state}`);
      }
      return;
    }

    if (ev.type === "poll_checkpoints") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (!chat || !member?.mr || !ev.checkpoints) return;
      member.mr.checkpointsSummary = ev.checkpoints;
      this._emitChatUpdated(chat);

      if (ev.checkpoints.allPass) {
        const dev = this._findPairedDev(chat, member);
        const devBusy = dev ? Boolean(this._runtimes.get(this._runtimeKey(chat.id, dev.id))?.busy) : false;
        const alreadyNotifiedRecently =
          member.mr.allPassNotifiedAt && Date.now() - member.mr.allPassNotifiedAt < 15 * 60 * 1000;
        if (!devBusy && !alreadyNotifiedRecently) {
          await this._forwardMrApproved(chat, member, {
            reason: "巡检检测到全部卡点通过",
            checkpoints: ev.checkpoints,
          });
        }
      }
      return;
    }

    if (ev.type === "poll_pending_ai_comments") {
      const chat = this._getRawChat(ev.chatId);
      const member = chat?.members?.find((m) => m.id === ev.memberId);
      if (!chat || !member?.mr || !Array.isArray(ev.pendingAi) || ev.pendingAi.length === 0) return;
      const sig = ev.pendingAi
        .map((c) => c.noteId)
        .sort()
        .join(",");
      if (member.mr.lastNotifiedPendingAiSig === sig) return;
      member.mr.lastNotifiedPendingAiSig = sig;
      const preview = ev.pendingAi
        .slice(0, 6)
        .map((c, i) => `${i + 1}. [noteId=${c.noteId}] ${c.filePath ? `(${c.filePath}) ` : ""}${c.body.replace(/\s+/g, " ").slice(0, 140)}`)
        .join("\n");
      await this._forwardMrFeedbackToDev(chat, member, {
        source: "fallback_poll_ai_comments",
        reviewerName: "CR 助手",
        feedbackText: `巡检发现 ${ev.pendingAi.length} 条待确认 (status=3) CR 助手评论：\n${preview}`,
        skipRoundIncrement: true,
      });
    }
  }

  // MARK: - Auto-Reply <-> Collab Chat On-Demand Bidirectional Bridge

  getActiveChatsForRouting({ limit = 15 } = {}) {
    const maxItems = Math.max(1, Math.min(30, Number(limit || 15)));
    return (this.state.chats || [])
      .filter((c) => c && c.status !== "archived")
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
      .slice(0, maxItems)
      .map((c) => {
        const nonSystem = (c.timeline || []).filter((e) => e && e.kind !== "system" && String(e.text || "").trim());
        const firstEntry = nonSystem[0] || null;
        const latestEntry = nonSystem[nonSystem.length - 1] || null;
        const repoPath = c.worktree?.repoPath || c.defaultCwd || "";
        const repoName = repoPath ? path.basename(repoPath) : "";
        const mrRefs = (c.members || [])
          .filter((m) => m.role === "mr_review" && m.mr)
          .map((m) => ({
            repoName: m.mr.repoName || "",
            repoId: m.mr.repoId || "",
            mrId: m.mr.mrId || "",
            title: m.mr.title || "",
            status: m.status || "",
          }));
        return {
          id: c.id,
          title: c.title,
          defaultCwd: c.defaultCwd || "",
          repoName,
          linkedSessionId: c.linkedSession?.sessionId || "",
          linkedSessionTitle: c.linkedSession?.sessionTitle || "",
          updatedAt: c.updatedAt || c.createdAt || 0,
          mrRefs,
          originSnippet: firstEntry ? String(firstEntry.text || "").replace(/\s+/g, " ").trim().slice(0, 180) : "",
          latestSnippet: latestEntry ? String(latestEntry.text || "").replace(/\s+/g, " ").trim().slice(0, 180) : "",
        };
      });
  }

  async _deliverExternalTriggerToModerator(
    chat,
    promptText,
    { systemNotice = "", senderLabel = "外部消息", auditId = "", source = "external_inbound" } = {},
  ) {
    if (!chat) return null;
    const cleanText = String(promptText ?? "").trim();
    if (!cleanText) return null;

    if (systemNotice && String(systemNotice).trim()) {
      this._appendTimeline(chat, {
        kind: "system",
        sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
        text: String(systemNotice).trim(),
        level: "info",
        meta: { source, originAuditId: auditId || "" },
      });
    }

    const triggerEntry = this._appendTimeline(
      chat,
      {
        kind: "owner",
        sender: { memberId: "owner", role: "owner", label: "我", roleTag: "" },
        text: cleanText,
        meta: {
          externalInbound: true,
          source,
          senderLabel: String(senderLabel || "外部消息"),
          originAuditId: auditId || "",
        },
      },
      { incrementUnread: true },
    );

    const mod = chat.members.find((m) => m.role === "moderator") || chat.members[0];
    if (!mod) return triggerEntry;

    await this._enqueueMemberTurn(chat.id, mod.id, {
      triggerPrompt: cleanText,
      fromLabel: String(senderLabel || "外部消息"),
      ownerEntryId: triggerEntry.id,
      replyToForAnswer: null,
      interrupt: false,
      clearQueue: false,
      isAutoHandoff: false,
    });
    return triggerEntry;
  }

  _buildExternalTriggerPrompt({
    resolvedTitle,
    sessionId,
    chatType = "dm",
    auditEntry = null,
    recentMessages = [],
    prompt = "",
    autoReplyOnComplete = false,
    source = "auto_reply",
    triage = null,
    reused = false,
  }) {
    const contextLines = [];
    const isBot = source === "bot_triage" || Boolean(auditEntry?.senderType && auditEntry.senderType !== "USER");

    if (isBot) {
      const scopeLabel = chatType === "group" ? "群聊" : "私聊";
      const modeLabel = reused ? "自动复用本协作群" : "自动新建协作群";
      contextLines.push(
        `【来自外部${scopeLabel}「${resolvedTitle}」(${sessionId}) 的机器人消息 · ${modeLabel}】`,
      );
      if (auditEntry?.senderName) {
        contextLines.push(
          `发送者：${auditEntry.senderName}${auditEntry.senderType ? ` (${auditEntry.senderType})` : " (BOT)"}`,
        );
      }
      if (triage?.reason) {
        contextLines.push(`快速模型判定：${triage.reason}`);
      }
      if (triage?.taskSummary) {
        contextLines.push(`任务摘要：${triage.taskSummary}`);
      }
    }

    if (Array.isArray(recentMessages) && recentMessages.length > 0) {
      contextLines.push(`${contextLines.length ? "\n" : ""}【来自外部会话近期上下文】`);
      for (const m of recentMessages.slice(-8)) {
        contextLines.push(`- ${m.senderName || "成员"}：${String(m.text || m.cleanText || "").replace(/\s+/g, " ").slice(0, 220)}`);
        if (m.replyText) {
          contextLines.push(`  ↳ 已自动回复：${String(m.replyText).replace(/\s+/g, " ").slice(0, 220)}`);
        }
      }
    }
    if (auditEntry) {
      const quoteBlock = Array.isArray(auditEntry.quotes) && auditEntry.quotes.length > 0
        ? auditEntry.quotes.map((q) => `> ${q.fromName || q.fromId}: ${String(q.text || "").slice(0, 240)}`).join("\n")
        : "";
      contextLines.push(
        `\n【触发消息】${auditEntry.senderName || "对方"}：${String(auditEntry.cleanText || auditEntry.text || "").trim()}`,
      );
      if (quoteBlock) {
        contextLines.push(`引用内容：\n${quoteBlock}`);
      }
    }
    if (prompt && String(prompt).trim() && String(prompt).trim() !== String(triage?.taskSummary || "").trim()) {
      contextLines.push(`\n【任务说明】\n${String(prompt).trim()}`);
    }
    if (isBot) {
      contextLines.push(
        `\n（职责提示：若该消息请求评审/核准他人提交的 PR/MR，请主管理立即通过 \`invite_role\` 拉入 \`role: "mr_review", reviewMode: "peer_review"\` 角色展开只读审查，并按需同步结果回外部会话。）`,
      );
      if (autoReplyOnComplete) {
        contextLines.push(
          `（已开启「收口后自动回发」：完成评审/排查得出明确结论后，可使用 \`send_external_reply\`（或已安装通道插件的回复动作，带 \`mentionSender: true\` 与 \`refMsgId: "auto"\`）将结果发回外部会话 ${sessionId}。）`,
        );
      } else {
        contextLines.push(
          `（当前未开启自动回发：请先在协作群内由主管理协调「MR 评审」/研发/测试完成实际核查或代码评审，整理清晰结论与建议回复等待主人确认；待主人明确指示后再回发外部会话 ${sessionId}。）`,
        );
      }
    } else if (autoReplyOnComplete) {
      contextLines.push(
        "\n（已开启「收口后自动回发」：得出明确结论或完成排查修复后，请主管理使用 `send_external_reply`（或已安装通道插件的回复动作）将结果发回该外部会话。）",
      );
    }

    return contextLines.join("\n").trim() || `请协助跟进来自外部会话「${resolvedTitle}」的事项。`;
  }

  openOrReuseChatFromExternalMessage({
    sessionId,
    sessionTitle = "",
    chatType = "dm",
    auditEntry = null,
    recentMessages = [],
    title = "",
    prompt = "",
    defaultCwd = "",
    autoReplyOnComplete = false,
    initialRoles = [],
    targetChatId = "",
    source = "auto_reply",
    triage = null,
    channel = "",
    channelMeta = null,
    extraMeta = null,
    ...restMeta
  } = {}) {
    const sid = String(sessionId || "").trim();
    if (!sid) throw new Error("缺少外部会话 sessionId");
    const effectiveChannel = String(
      channel ||
        channelMeta?.channelId ||
        auditEntry?.channel ||
        auditEntry?.channelMeta?.channelId ||
        "",
    ).trim();

    // Transparently collect plugin-defined session metadata fields from auditEntry/options
    const pluginMeta = {};
    const reserved = new Set([
      "id",
      "ts",
      "msgId",
      "sessionId",
      "sessionTitle",
      "chatType",
      "senderId",
      "senderName",
      "senderType",
      "senderUserName",
      "lastSenderUserName",
      "text",
      "cleanText",
      "replyText",
      "status",
      "reason",
      "error",
      "quotes",
      "mentions",
      "channel",
      "channelId",
      "channelMeta",
      "channelHeader",
      "header",
      "questionId",
      "sourceMessageId",
      "messageId",
      "source",
      "autoReplyOnComplete",
    ]);
    const collectExtra = (obj) => {
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
      for (const [k, v] of Object.entries(obj)) {
        if (reserved.has(k) || v === undefined || v === null) continue;
        if (typeof v === "string" && v.trim()) pluginMeta[k] = v.trim();
        else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) pluginMeta[k] = v;
      }
    };
    const metaBags = [
      auditEntry?.channelMeta,
      auditEntry,
      extraMeta?.channelMeta,
      extraMeta,
      channelMeta,
      restMeta,
    ];
    for (const bag of metaBags) {
      collectExtra(bag);
    }

    const pickStr = (keys, bags = metaBags) => {
      let out = "";
      for (const bag of bags) {
        if (!bag || typeof bag !== "object" || Array.isArray(bag)) continue;
        for (const key of keys) {
          const v = bag[key];
          if (typeof v === "string" && v.trim()) {
            out = v.trim();
          }
        }
      }
      return out;
    };

    const resolvedBindingId = pickStr(["bindingId"]);
    const resolvedBotName = pickStr(["botName"]);
    const resolvedChannelHeader = pickStr(["channelHeader", "header"]);
    const resolvedSourceMessageId =
      pickStr(["sourceMessageId", "messageId"]) || String(auditEntry?.msgId || "").trim();

    const mergedSource = mergeLinkedSources(
      auditEntry?.channelMeta?.source,
      extraMeta?.channelMeta?.source,
      extraMeta?.source,
      channelMeta?.source,
      restMeta?.source,
    );
    const sourceDirection = String(mergedSource?.direction || "").trim().toLowerCase();
    const rawUserFromMeta =
      pickStr(["senderUserName", "lastSenderUserName"]) || String(mergedSource?.username || "").trim();
    const resolvedSenderUserName = rawUserFromMeta.replace(/^@+/, "").trim();

    const explicitOverrideQid = pickStr(["questionId"], [extraMeta?.channelMeta, extraMeta, restMeta]);
    const explicitAnyQid = pickStr(["questionId"]);
    let resolvedQuestionId = "";
    if (sourceDirection === "answer") {
      resolvedQuestionId = "";
    } else if (explicitOverrideQid) {
      resolvedQuestionId = normalizeLinkedQuestionId(explicitOverrideQid);
    } else if (explicitAnyQid) {
      resolvedQuestionId = normalizeLinkedQuestionId(explicitAnyQid);
    } else if (mergedSource) {
      resolvedQuestionId = extractReplyableLinkedQuestionId(mergedSource);
    }

    if (resolvedBindingId) pluginMeta.bindingId = resolvedBindingId;
    if (resolvedBotName) pluginMeta.botName = resolvedBotName;

    const resolvedTitle =
      String(sessionTitle || "").trim() ||
      this.deps.enrichSessionTitle?.(sid) ||
      auditEntry?.senderName ||
      sid;

    const linkedData = normalizeLinkedSession({
      ...pluginMeta,
      sessionId: sid,
      sessionTitle: resolvedTitle,
      chatType,
      originAuditId: auditEntry?.id || "",
      autoReplyOnComplete: Boolean(autoReplyOnComplete),
      lastSenderId: String(auditEntry?.senderId || "").trim(),
      lastSenderName: String(auditEntry?.senderName || "").trim(),
      lastSenderType: String(auditEntry?.senderType || "").trim(),
      lastMsgId: String(auditEntry?.msgId || "").trim(),
      ...(resolvedSenderUserName ? { lastSenderUserName: resolvedSenderUserName } : {}),
      ...(resolvedChannelHeader ? { channelHeader: resolvedChannelHeader } : {}),
      ...(resolvedSourceMessageId ? { sourceMessageId: resolvedSourceMessageId } : {}),
      ...(resolvedQuestionId ? { questionId: resolvedQuestionId } : {}),
      ...(effectiveChannel ? { channel: effectiveChannel } : {}),
    });

    const candidateId = String(targetChatId || "").trim();
    const existing = candidateId ? this._getRawChat(candidateId) : null;
    if (existing && existing.status !== "archived") {
      if (!existing.linkedSession?.sessionId) {
        existing.linkedSession = linkedData;
      } else if (existing.linkedSession.sessionId === sid) {
        const hasNewInbound = Boolean(auditEntry || channelMeta);
        const nextLinked = {
          ...existing.linkedSession,
          ...pluginMeta,
          ...(auditEntry?.senderId ? { lastSenderId: String(auditEntry.senderId).trim() } : {}),
          ...(auditEntry?.senderName ? { lastSenderName: String(auditEntry.senderName).trim() } : {}),
          ...(auditEntry?.senderType ? { lastSenderType: String(auditEntry.senderType).trim() } : {}),
          ...(auditEntry?.msgId ? { lastMsgId: String(auditEntry.msgId).trim() } : {}),
          ...(effectiveChannel ? { channel: effectiveChannel } : {}),
        };
        if (hasNewInbound) {
          if (resolvedSenderUserName) nextLinked.lastSenderUserName = resolvedSenderUserName;
          else delete nextLinked.lastSenderUserName;

          if (resolvedChannelHeader) nextLinked.channelHeader = resolvedChannelHeader;
          else delete nextLinked.channelHeader;

          if (resolvedSourceMessageId) nextLinked.sourceMessageId = resolvedSourceMessageId;
          else delete nextLinked.sourceMessageId;

          if (resolvedQuestionId) nextLinked.questionId = resolvedQuestionId;
          else delete nextLinked.questionId;
        } else {
          if (resolvedSenderUserName) nextLinked.lastSenderUserName = resolvedSenderUserName;
          if (resolvedChannelHeader) nextLinked.channelHeader = resolvedChannelHeader;
          if (resolvedSourceMessageId) nextLinked.sourceMessageId = resolvedSourceMessageId;
          if (resolvedQuestionId) nextLinked.questionId = resolvedQuestionId;
        }
        existing.linkedSession = normalizeLinkedSession(nextLinked);
      }
      if (defaultCwd && String(defaultCwd).trim() && !existing.defaultCwd) {
        existing.defaultCwd = String(defaultCwd).trim();
      }
      const followUpPrompt = this._buildExternalTriggerPrompt({
        resolvedTitle,
        sessionId: sid,
        chatType,
        auditEntry,
        recentMessages,
        prompt,
        autoReplyOnComplete:
          existing.linkedSession?.sessionId === sid
            ? Boolean(existing.linkedSession?.autoReplyOnComplete)
            : Boolean(autoReplyOnComplete),
        source,
        triage,
        reused: true,
      });
      const senderName = auditEntry?.senderName || "外部消息";
      const noticeReason = triage?.reason ? `（${triage.reason}）` : "";
      const systemNotice = `收到来自「${resolvedTitle}」的${source === "bot_triage" ? "机器人消息" : "消息"}（${senderName}），已自动复用本协作群${noticeReason}`;
      void this._deliverExternalTriggerToModerator(existing, followUpPrompt, {
        systemNotice,
        senderLabel: senderName,
        auditId: auditEntry?.id || "",
        source,
      }).catch((err) => {
        this.logger.error?.(`[collab] deliver external follow-up failed for ${existing.id}: ${err.message}`);
      });
      return {
        chat: this._formatChatForApi(existing),
        reused: true,
        created: false,
      };
    }

    const channelBadge = effectiveChannel ? `[${effectiveChannel}] ` : "[外部] ";
    const chatTitle =
      String(title || "").trim() ||
      `${channelBadge}${resolvedTitle}${auditEntry?.cleanText ? ` · ${String(auditEntry.cleanText).replace(/\s+/g, " ").slice(0, 22)}` : ""}`;

    const fullInitialPrompt = this._buildExternalTriggerPrompt({
      resolvedTitle,
      sessionId: sid,
      chatType,
      auditEntry,
      recentMessages,
      prompt,
      autoReplyOnComplete,
      source,
      triage,
      reused: false,
    });

    const createdChat = this.createChat({
      title: chatTitle,
      defaultCwd,
      initialRoles,
      linkedSession: linkedData,
      initialPrompt: fullInitialPrompt,
      directToModerator: true,
      directToModeratorMeta: {
        senderLabel: auditEntry?.senderName || "外部消息",
        auditId: auditEntry?.id || "",
        source,
      },
    });
    return {
      chat: createdChat,
      reused: false,
      created: true,
    };
  }

  createChatFromAutoReply(options = {}) {
    return this.openOrReuseChatFromExternalMessage({ ...options, source: options.source || "auto_reply" }).chat;
  }

  async sendResultToExternalSession(
    chatId,
    {
      text,
      sessionId = "",
      refMsgId = null,
      mentions = [],
      mentionSender = false,
      authorLabel = "我",
      channel = "",
      bindingId = "",
      extraMeta = null,
      ...restOpts
    } = {},
  ) {
    const chat = this._getRawChat(chatId);
    if (!chat) throw new Error(`协作对话不存在: ${chatId}`);
    const bridge = this.deps.bridge;
    if (!bridge || typeof bridge.sendDirectMessage !== "function") {
      throw new Error("消息桥接器不可用");
    }

    const linked = chat.linkedSession || null;
    const sid = String(sessionId || linked?.sessionId || "").trim();
    const cleanText = String(text || "").trim();
    if (!sid) throw new Error("该协作对话未绑定外部会话，请指定目标 sessionId");
    if (!cleanText) throw new Error("发送给外部会话的内容不能为空");

    const peerMemberWithReq = (chat.members || []).find(
      (m) => m.role === "mr_review" && m.engine === "agy" && (m.peerMr?.requesterId || m.peerMr?.requesterName),
    );
    const sameLinkedSession = Boolean(linked?.sessionId && linked.sessionId === sid);

    // Transparently merge plugin-defined metadata from linkedSession + caller options
    const passthroughMeta = {};
    const skipKeys = new Set([
      "sessionId",
      "sessionTitle",
      "chatType",
      "originAuditId",
      "autoReplyOnComplete",
      "lastSenderId",
      "lastSenderName",
      "lastSenderType",
      "lastSenderUserName",
      "lastMsgId",
      "channel",
      "channelId",
      "channelHeader",
      "channelMeta",
      "source",
    ]);
    const mergeMetaObject = (bag) => {
      if (!bag || typeof bag !== "object" || Array.isArray(bag)) return;
      if (bag.channelMeta && typeof bag.channelMeta === "object" && !Array.isArray(bag.channelMeta)) {
        mergeMetaObject(bag.channelMeta);
      }
      for (const [k, v] of Object.entries(bag)) {
        if (skipKeys.has(k) || v === undefined || v === null || v === "") continue;
        if (k === "header" || k === "messageId") continue;
        passthroughMeta[k] = typeof v === "string" ? v.trim() : v;
      }
      if (!bag.sourceMessageId && typeof bag.messageId === "string" && bag.messageId.trim()) {
        passthroughMeta.sourceMessageId = bag.messageId.trim();
      }
    };
    if (sameLinkedSession && linked) {
      mergeMetaObject(linked);
    }
    for (const bag of [extraMeta, restOpts]) {
      mergeMetaObject(bag);
    }
    if (bindingId) {
      passthroughMeta.bindingId = String(bindingId).trim();
    }

    const effectiveChannel = String(
      channel || (sameLinkedSession ? linked?.channel : "") || "",
    ).trim();

    // Legacy persisted chat fallback: parse linkedSession.channelHeader via channel adapter
    let parsedHeaderSource = null;
    let resolvedSenderUserName = sameLinkedSession
      ? String(linked?.lastSenderUserName || "").replace(/^@+/, "").trim()
      : "";
    if (
      sameLinkedSession &&
      linked?.channelHeader &&
      (!passthroughMeta.questionId || !resolvedSenderUserName)
    ) {
      let adapter =
        (effectiveChannel ? bridge.getChannel?.(effectiveChannel) : null) ||
        (linked.channel ? bridge.getChannel?.(linked.channel) : null) ||
        null;
      if (
        typeof adapter?.parseInboundText !== "function" &&
        typeof bridge.getChannelsMap === "function"
      ) {
        const channelsMap = bridge.getChannelsMap();
        let firstParser = null;
        for (const ch of channelsMap.values()) {
          if (typeof ch?.parseInboundText !== "function") continue;
          if (!firstParser) firstParser = ch;
          if (
            (passthroughMeta.bindingId && ch.getBinding?.(passthroughMeta.bindingId)) ||
            ch.findBindingBySessionId?.(sid)
          ) {
            adapter = ch;
            break;
          }
        }
        if (typeof adapter?.parseInboundText !== "function") adapter = firstParser;
      }
      if (typeof adapter?.parseInboundText === "function") {
        try {
          const parsedHeader = adapter.parseInboundText(linked.channelHeader);
          if (parsedHeader?.source && typeof parsedHeader.source === "object") {
            parsedHeaderSource = parsedHeader.source;
            if (
              !passthroughMeta.questionId &&
              linked.lastSenderType !== "USER" &&
              parsedHeaderSource.kind === "bot" &&
              parsedHeaderSource.direction === "ask" &&
              parsedHeaderSource.questionId
            ) {
              passthroughMeta.questionId = normalizeLinkedQuestionId(parsedHeaderSource.questionId);
            }
            if (
              !resolvedSenderUserName &&
              linked.lastSenderType !== "BOT" &&
              parsedHeaderSource.kind === "person" &&
              parsedHeaderSource.username
            ) {
              const candidateUsername = String(parsedHeaderSource.username).replace(/^@+/, "").trim();
              if (isLinkedAsciiUsername(candidateUsername)) {
                resolvedSenderUserName = candidateUsername;
              }
            }
          }
        } catch {
          // Ignore header parse errors from adapters
        }
      }
    }

    let effectiveRefMsgId = refMsgId;
    if (effectiveRefMsgId === "auto") {
      effectiveRefMsgId =
        (sameLinkedSession ? linked?.lastMsgId || linked?.sourceMessageId : "") ||
        (peerMemberWithReq?.peerMr?.replySessionId === sid ? peerMemberWithReq.peerMr.requesterMsgId : "") ||
        null;
    }

    const isPeerTargetBot =
      sameLinkedSession &&
      linked?.lastSenderType !== "USER" &&
      (linked?.lastSenderType === "BOT" ||
        parsedHeaderSource?.kind === "bot" ||
        Boolean(passthroughMeta.questionId));
    const peerSenderId = isPeerTargetBot ? String(linked?.lastSenderId || "").trim() : "";
    const peerSenderName = isPeerTargetBot
      ? String(linked?.lastSenderName || parsedHeaderSource?.name || "").trim()
      : "";

    let effectiveMentions = Array.isArray(mentions)
      ? mentions.filter((m) => m && typeof m === "object").map((m) => ({ ...m }))
      : [];
    if (effectiveMentions.length > 0 && sameLinkedSession && resolvedSenderUserName && !isPeerTargetBot) {
      for (const m of effectiveMentions) {
        if (m.username) continue;
        const mUid = String(m.uid || m.userId || m.targetId || "").trim();
        const mName = String(m.name || m.displayName || "").replace(/^@+/, "").trim();
        if (
          (linked?.lastSenderId && mUid && mUid === linked.lastSenderId) ||
          (linked?.lastSenderName && mName && mName.toLowerCase() === linked.lastSenderName.toLowerCase())
        ) {
          m.username = resolvedSenderUserName;
        }
      }
    }
    if (effectiveMentions.length === 0 && mentionSender) {
      const uid =
        (sameLinkedSession ? linked?.lastSenderId : "") ||
        (peerMemberWithReq?.peerMr?.replySessionId === sid ? peerMemberWithReq.peerMr.requesterId : "") ||
        "";
      const name =
        (sameLinkedSession ? linked?.lastSenderName : "") ||
        (peerMemberWithReq?.peerMr?.replySessionId === sid ? peerMemberWithReq.peerMr.requesterName : "") ||
        "";
      const username = sameLinkedSession && !isPeerTargetBot ? resolvedSenderUserName : "";
      if (uid || name || username) {
        effectiveMentions = [
          {
            uid,
            name: name || username || uid,
            ...(username ? { username } : {}),
            ...(isPeerTargetBot ? { isPeerBot: true } : {}),
          },
        ];
      }
    }

    const sent = await bridge.sendDirectMessage(sid, cleanText, {
      ...passthroughMeta,
      ...(peerSenderId ? { peerSenderId } : {}),
      ...(peerSenderName ? { peerSenderName } : {}),
      refMsgId: effectiveRefMsgId || null,
      mentions: effectiveMentions,
      source: "collab_chat_reply",
      authorName: `${chat.title}（${authorLabel}）`,
      ...(effectiveChannel ? { channel: effectiveChannel } : {}),
    });
    const sessionTitle =
      this.deps.enrichSessionTitle?.(sid) ||
      (linked?.sessionId === sid ? linked.sessionTitle : "") ||
      sid;

    const mentionNote =
      Array.isArray(sent.mentions) && sent.mentions.length > 0
        ? `（@${sent.mentions.map((m) => m.name).join(" @")}）`
        : "";
    const channelNote = effectiveChannel ? `（${effectiveChannel}）` : "";
    const sentVia = sent.sent?.sendResult?.via || "";
    const viaNote = sentVia ? `（via=${sentVia}）` : "";

    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "外部回发", roleTag: "" },
      text: `已向外部会话「${sessionTitle}」${channelNote}${viaNote}${mentionNote}发送结果：\n${sent.sentText}`,
      level: "success",
      meta: {
        ...passthroughMeta,
        sessionId: sid,
        sessionTitle,
        refMsgId: effectiveRefMsgId || "",
        mentions: sent.mentions || [],
        ...(effectiveChannel ? { channel: effectiveChannel } : {}),
        ...(sentVia ? { via: sentVia } : {}),
      },
    });

    return {
      ok: true,
      ...passthroughMeta,
      sessionId: sid,
      sessionTitle,
      sentText: sent.sentText,
      mentions: sent.mentions || [],
      refMsgId: effectiveRefMsgId || "",
      ...(effectiveChannel ? { channel: effectiveChannel } : {}),
      ...(sentVia ? { via: sentVia } : {}),
      chat: this._formatChatForApi(chat),
    };
  }

  // MARK: - Session Resources, Preview Servers & Workspaces

  _requireChat(chatId) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    return chat;
  }

  _requireResourceManager() {
    const rm = this.deps.resourceManager;
    if (!rm) {
      const err = new Error("资源管理器不可用");
      err.statusCode = 500;
      throw err;
    }
    return rm;
  }

  getChatWorkspaces(chatId) {
    const chat = this._requireChat(chatId);
    const fallbackCwd = this.getEffectiveCwd(chat);
    const rm = this.deps.resourceManager;
    const workspaces = rm
      ? rm.getChatWorkspaces(chat, fallbackCwd)
      : fallbackCwd
        ? [
            {
              id: "ws_primary",
              path: fallbackCwd,
              label: path.basename(fallbackCwd) || fallbackCwd,
              kind: "default",
              memberLabels: [],
              isPrimary: true,
            },
          ]
        : [];
    const primaryCwd = workspaces.find((w) => w.isPrimary)?.path || workspaces[0]?.path || fallbackCwd;
    return { workspaces, primaryCwd };
  }

  syncResources(chatId) {
    const chat = this._requireChat(chatId);
    const fallbackCwd = this.getEffectiveCwd(chat);
    const rm = this.deps.resourceManager;
    if (!rm) {
      return {
        changed: false,
        resources: Array.isArray(chat.resources) ? chat.resources : [],
        previewServers: [],
        workspaces: this.getChatWorkspaces(chatId).workspaces,
      };
    }
    const res = rm.syncChatResources(chat, { fallbackCwd });
    if (res?.changed) {
      this._emitChatUpdated(chat);
    }
    return {
      changed: Boolean(res?.changed),
      resources: Array.isArray(res?.resources) ? res.resources : Array.isArray(chat.resources) ? chat.resources : [],
      previewServers: rm.listPreviewServers(chat.id),
      workspaces: rm.getChatWorkspaces(chat, fallbackCwd),
    };
  }

  addResource(chatId, payload = {}) {
    const chat = this._requireChat(chatId);
    const rm = this._requireResourceManager();
    const fallbackCwd = this.getEffectiveCwd(chat);
    let resource;
    if ((typeof payload.dataBase64 === "string" && payload.dataBase64.trim()) || Buffer.isBuffer(payload.buffer)) {
      resource = rm.saveEvidenceFile(chat, {
        name: payload.name || payload.fileName || "evidence.png",
        dataBase64: payload.dataBase64,
        buffer: payload.buffer,
        mimeType: payload.mimeType || "",
        kind: payload.kind || "evidence",
        title: payload.title || "",
        url: payload.url || "",
        summary: payload.summary || "",
        linkedTestId: payload.linkedTestId || "",
        meta: payload.meta && typeof payload.meta === "object" ? payload.meta : {},
      });
    } else {
      resource = rm.registerExplicitResource(chat, payload, {
        source: payload.source || "manual",
        memberId: payload.memberId || "",
        memberLabel: payload.memberLabel || "我",
        fallbackCwd,
      });
    }
    this._emitChatUpdated(chat);
    return { resource, resources: Array.isArray(chat.resources) ? chat.resources : [] };
  }

  updateResource(chatId, rid, patch = {}) {
    const chat = this._requireChat(chatId);
    const rm = this._requireResourceManager();
    const resource = rm.updateChatResource(chat, rid, patch);
    if (!resource) {
      const err = new Error(`资源不存在: ${rid}`);
      err.statusCode = 404;
      throw err;
    }
    this._emitChatUpdated(chat);
    return { resource, resources: Array.isArray(chat.resources) ? chat.resources : [] };
  }

  removeResource(chatId, rid) {
    const chat = this._requireChat(chatId);
    const rm = this._requireResourceManager();
    const removed = rm.removeChatResource(chat, rid);
    if (removed) {
      this._emitChatUpdated(chat);
    }
    return { removed: Boolean(removed), resources: Array.isArray(chat.resources) ? chat.resources : [] };
  }

  async rerunTestResource(chatId, rid) {
    const chat = this._requireChat(chatId);
    const rm = this._requireResourceManager();
    const fallbackCwd = this.getEffectiveCwd(chat);
    const resource = await rm.rerunTestResource(chat, rid, {
      fallbackCwd,
      onUpdate: () => {
        this._emitChatUpdated(chat);
      },
    });
    this._emitChatUpdated(chat);
    return { resource, resources: Array.isArray(chat.resources) ? chat.resources : [] };
  }

  async startPreviewServer(chatId, opts = {}) {
    const chat = this._requireChat(chatId);
    const rm = this._requireResourceManager();
    const fallbackCwd = this.getEffectiveCwd(chat);
    const mode =
      opts.mode ||
      (opts.port !== undefined && opts.port !== "" ? "bind-port" : opts.command ? "command" : "static");
    const server = await rm.startPreviewServer(chat, {
      cwd: opts.cwd || "",
      command: opts.command || "",
      mode,
      port: opts.port !== undefined && opts.port !== "" ? Number(opts.port) : undefined,
      domain: opts.domain || chat.previewDomain || "",
      label: opts.label || "",
      forceUnsafe: Boolean(opts.forceUnsafe),
      fallbackCwd,
    });
    this._emitChatUpdated(chat);
    return {
      server,
      servers: rm.listPreviewServers(chat.id),
      resources: Array.isArray(chat.resources) ? chat.resources : [],
    };
  }

  async stopPreviewServer(chatId, sid) {
    const chat = this._requireChat(chatId);
    const rm = this._requireResourceManager();
    const stopped = await rm.stopPreviewServer(chat.id, sid);
    this._emitChatUpdated(chat);
    return {
      stopped: Boolean(stopped),
      servers: rm.listPreviewServers(chat.id),
      resources: Array.isArray(chat.resources) ? chat.resources : [],
    };
  }

  async restartPreviewServer(chatId, sid) {
    const chat = this._requireChat(chatId);
    const rm = this._requireResourceManager();
    const fallbackCwd = this.getEffectiveCwd(chat);
    const server = await rm.restartPreviewServer(chat, sid, { fallbackCwd });
    this._emitChatUpdated(chat);
    return {
      server,
      servers: rm.listPreviewServers(chat.id),
      resources: Array.isArray(chat.resources) ? chat.resources : [],
    };
  }

  async captureBrowserSnapshot(chatId, opts = {}) {
    const chat = this._requireChat(chatId);
    const rm = this._requireResourceManager();
    const resource = await rm.captureUrlSnapshot(chat, {
      url: opts.url || "",
      width: opts.width,
      height: opts.height,
      title: opts.title || "",
      linkedTestId: opts.linkedTestId || "",
    });
    this._emitChatUpdated(chat);
    return { resource, resources: Array.isArray(chat.resources) ? chat.resources : [] };
  }

  // MARK: - Checkpoint Persistence & Restart Auto-Recovery

  _ensureCheckpoint(chat, defaultStatus = "live") {
    if (!chat.checkpoint || typeof chat.checkpoint !== "object") {
      chat.checkpoint = {
        version: 1,
        status: defaultStatus,
        reason: "",
        pauseReason: "",
        interruptedAt: 0,
        updatedAt: Date.now(),
        resumedAt: 0,
        attempts: 0,
        inFlight: {},
        queues: {},
        activeBatch: null,
        activeBatches: [],
        resumingMemberIds: [],
        lastRecovery: null,
      };
    }
    if (!chat.checkpoint.inFlight || typeof chat.checkpoint.inFlight !== "object") {
      chat.checkpoint.inFlight = {};
    }
    if (!chat.checkpoint.queues || typeof chat.checkpoint.queues !== "object") {
      chat.checkpoint.queues = {};
    }
    if (!Array.isArray(chat.checkpoint.resumingMemberIds)) {
      chat.checkpoint.resumingMemberIds = [];
    }
    return chat.checkpoint;
  }

  _recordMemberConversationId(chat, member, convId, session = null) {
    if (!this._isChatLive(chat) || !member || !chat.members?.some((m) => m?.id === member.id))
      return this._agyCleaner.scheduleLate(member, [convId, session?.conversationId], { chat, waitSessions: session ? [session] : [], reason: "late_conv_id" }), false;
    const clean = String(convId || "").trim();
    if (!clean) return false;
    let changed = false;
    if (member.conversationId !== clean) {
      member.conversationId = clean;
      changed = true;
    }
    const key = this._runtimeKey(chat.id, member.id);
    if (this._injectedCapabilityPacks.has(key) || Array.isArray(member.injectedCapabilityPacks)) {
      this._injectedCapabilityPackConvIds.set(key, clean);
    }
    const inFlightItem = chat.checkpoint?.inFlight?.[member.id];
    if (inFlightItem && inFlightItem.conversationId !== clean) {
      inFlightItem.conversationId = clean;
      chat.checkpoint.updatedAt = Date.now();
      changed = true;
    }
    if (changed) {
      this._persistChat(chat);
    }
    return changed;
  }

  _hasPendingInterruptedCheckpoint(chat) {
    const cp = chat?.checkpoint;
    if (!cp || typeof cp !== "object") return false;
    const hasInterruptedInFlight = Object.entries(cp.inFlight || {}).some(([mid, it]) => {
      if (!it || Number(it.interruptedAt || 0) <= 0) return false;
      const rt = this._runtimes.get(this._runtimeKey(chat.id, mid));
      return !rt?.busy;
    });
    if (hasInterruptedInFlight) return true;
    return Object.entries(cp.queues || {}).some(([mid, q]) => {
      if (!Array.isArray(q) || q.length === 0) return false;
      const m = (chat.members || []).find((x) => x.id === mid);
      const rt = this._runtimes.get(this._runtimeKey(chat.id, mid));
      return m?.status === "interrupted" && !rt?.busy;
    });
  }

  _pruneCheckpointIfEmpty(chat) {
    const cp = chat?.checkpoint;
    if (!cp || typeof cp !== "object") return;
    if (!hasCheckpointWork(cp)) {
      chat.checkpoint = null;
      return;
    }
    if (cp.status === "resuming") {
      const remainingResuming = (cp.resumingMemberIds || []).filter(
        (mid) => Boolean(cp.inFlight?.[mid]) || (Array.isArray(cp.queues?.[mid]) && cp.queues[mid].length > 0),
      );
      cp.resumingMemberIds = remainingResuming;
      if (remainingResuming.length === 0) {
        if (this._hasPendingInterruptedCheckpoint(chat)) {
          cp.status = cp.pauseReason ? "paused" : "pending";
        } else {
          cp.status = "live";
          cp.reason = "";
          cp.pauseReason = "";
          cp.interruptedAt = 0;
        }
      }
    }
  }

  _syncCheckpointQueues(chat, memberId = "") {
    if (this._stopping || this._stopped || !this._isChatLive(chat) || chat.status === "archived") return;
    if (memberId) {
      const key = this._runtimeKey(chat.id, memberId);
      const q = this._queues.get(key);
      if (Array.isArray(q) && q.length > 0) {
        const cp = this._ensureCheckpoint(chat, "live");
        cp.queues[memberId] = q.map(serializeQueuedJobForCheckpoint).filter(Boolean);
        this._syncCheckpointActiveBatch(chat, cp);
        cp.updatedAt = Date.now();
      } else if (chat.checkpoint?.queues?.[memberId]) {
        delete chat.checkpoint.queues[memberId];
        this._syncCheckpointActiveBatch(chat, chat.checkpoint);
        chat.checkpoint.updatedAt = Date.now();
        this._pruneCheckpointIfEmpty(chat);
      }
      return;
    }
    if (chat.checkpoint) {
      this._syncCheckpointActiveBatch(chat, chat.checkpoint);
      chat.checkpoint.updatedAt = Date.now();
      this._pruneCheckpointIfEmpty(chat);
    }
  }

  _setCheckpointInFlight(chat, member, job, { startedAt = Date.now(), verifyAttempts = 0, lastActivity = "", planSteps = [], workLog = [] } = {}) {
    if (this._stopping || this._stopped || !this._isChatLive(chat) || chat.status === "archived" || !member) return;
    const cp = this._ensureCheckpoint(chat, "live");
    const key = this._runtimeKey(chat.id, member.id);
    const q = this._queues.get(key);
    if (Array.isArray(q) && q.length > 0) {
      cp.queues[member.id] = q.map(serializeQueuedJobForCheckpoint).filter(Boolean);
    } else {
      delete cp.queues[member.id];
    }
    const existingItem = cp.inFlight[member.id] || null;
    const attachments = resolveJobAttachments(chat, job, { fallbackItem: job.isRecoveryTurn ? job.recoveryItem : null, normalizeAttachments });
    cp.inFlight[member.id] = {
      memberId: member.id,
      memberLabel: member.label,
      role: member.role,
      triggerPrompt: resolveCheckpointTriggerPrompt(job),
      fromLabel: String(job.fromLabel || "我"),
      ownerEntryId: String(job.ownerEntryId || ""),
      ...(attachments.length ? { attachments } : {}),
      replyToForAnswer: job.replyToForAnswer && typeof job.replyToForAnswer === "object" ? { ...job.replyToForAnswer } : null,
      isAutoHandoff: Boolean(job.isAutoHandoff),
      isVerificationEscalation: Boolean(job.isVerificationEscalation),
      modeOverride: String(job.modeOverride || ""),
      mrContext: job.mrContext && typeof job.mrContext === "object" ? { ...job.mrContext } : null,
      batchId: job.batchId || null,
      batchTaskId: String(job.batchTaskId || ""),
      batchTaskSummary: normalizeCurrentTask(job.batchTaskSummary),
      conversationId: String(member.conversationId || existingItem?.conversationId || "").trim(),
      startedAt: Number(startedAt || Date.now()),
      lastActivity: String(lastActivity || "").slice(0, 240),
      planSteps:
        normalizePlanSteps(planSteps).length > 0
          ? normalizePlanSteps(planSteps)
          : job.isRecoveryTurn && Array.isArray(job.recoveryItem?.planSteps)
            ? normalizePlanSteps(job.recoveryItem.planSteps)
            : [],
      workLogSummary:
        workLog.length > 0
          ? buildWorkLogSummaryForCheckpoint(workLog)
          : job.isRecoveryTurn
            ? String(job.recoveryItem?.workLogSummary || "")
            : "",
      workLogTail:
        workLog.length > 0
          ? serializeWorkLogTailForCheckpoint(workLog)
          : job.isRecoveryTurn
            ? serializeWorkLogTailForCheckpoint(job.recoveryItem?.workLogTail || [])
            : [],
      verifyAttempts: Math.max(0, Number(verifyAttempts || 0)),
      resumeAttempts: Math.max(0, Number(job.resumeAttempts || 0)),
      interruptedAt: 0,
      interruptedReason: "",
    };
    this._syncCheckpointActiveBatch(chat, cp);
    cp.updatedAt = Date.now();
    // If a member that was previously paused/pending starts a brand-new non-recovery turn, check if any other interrupted items remain
    if (!job.isRecoveryTurn && (cp.status === "pending" || cp.status === "paused" || cp.status === "failed")) {
      if (!this._hasPendingInterruptedCheckpoint(chat)) {
        cp.status = "live";
        cp.reason = "";
        cp.pauseReason = "";
        cp.interruptedAt = 0;
      }
    }
  }

  _updateCheckpointInFlightProgress(chat, member, { lastActivity, planSteps, workLog, verifyAttempts, conversationId } = {}) {
    if (this._stopping || this._stopped || !this._isChatLive(chat) || !member) return false;
    const item = chat.checkpoint?.inFlight?.[member.id];
    if (!item) return false;
    if (lastActivity !== undefined) item.lastActivity = String(lastActivity || "").slice(0, 240);
    if (Array.isArray(planSteps) && planSteps.length > 0) item.planSteps = normalizePlanSteps(planSteps);
    if (Array.isArray(workLog) && workLog.length > 0) {
      item.workLogSummary = buildWorkLogSummaryForCheckpoint(workLog);
      item.workLogTail = serializeWorkLogTailForCheckpoint(workLog);
    }
    if (verifyAttempts !== undefined) item.verifyAttempts = Math.max(0, Number(verifyAttempts || 0));
    if (conversationId !== undefined) item.conversationId = String(conversationId || "").trim();
    this._syncCheckpointActiveBatch(chat, chat.checkpoint);
    chat.checkpoint.updatedAt = Date.now();
    return true;
  }

  _clearCheckpointInFlight(chat, memberId, { clearQueue = false } = {}) {
    if (this._stopping || this._stopped || !chat?.checkpoint) return;
    const cp = chat.checkpoint;
    delete cp.inFlight[memberId];
    if (clearQueue) {
      delete cp.queues[memberId];
    } else {
      const key = this._runtimeKey(chat.id, memberId);
      const q = this._queues.get(key);
      if (Array.isArray(q) && q.length > 0) {
        cp.queues[memberId] = q.map(serializeQueuedJobForCheckpoint).filter(Boolean);
      } else {
        delete cp.queues[memberId];
      }
    }
    if (Array.isArray(cp.resumingMemberIds) && cp.resumingMemberIds.includes(memberId)) {
      const hasMoreQueued = Array.isArray(cp.queues?.[memberId]) && cp.queues[memberId].length > 0;
      if (!hasMoreQueued) {
        cp.resumingMemberIds = cp.resumingMemberIds.filter((id) => id !== memberId);
      }
    }
    this._syncCheckpointActiveBatch(chat, cp);
    cp.updatedAt = Date.now();
    this._pruneCheckpointIfEmpty(chat);
  }

  _formatRecoveryForApi(chat) {
    const cp = chat?.checkpoint;
    if (!cp || typeof cp !== "object") return null;
    if (chat.status === "archived") return null;
    const status = String(cp.status || "");
    if (status !== "pending" && status !== "resuming" && status !== "paused" && status !== "failed") {
      return null;
    }

    const inFlight = cp.inFlight && typeof cp.inFlight === "object" ? cp.inFlight : {};
    const queues = cp.queues && typeof cp.queues === "object" ? cp.queues : {};

    const memberIds = [];
    const seen = new Set();
    const isMemberInRecoveryScope = (mid, memberObj) => {
      const item = inFlight[mid] || null;
      const qLen = Array.isArray(queues[mid]) ? queues[mid].length : 0;
      const inResumingList =
        status === "resuming" && Array.isArray(cp.resumingMemberIds) && cp.resumingMemberIds.includes(mid);
      if (inResumingList) return true;
      if (!item && qLen === 0) return false;
      const rt = this._runtimes.get(this._runtimeKey(chat.id, mid));
      // Exclude unrelated live turns (non-interrupted, non-resuming) running alongside a paused/pending sibling
      if (status !== "resuming" && rt?.busy && (!item || Number(item.interruptedAt || 0) === 0) && memberObj?.status !== "interrupted") {
        return false;
      }
      return true;
    };
    for (const m of chat.members || []) {
      if (!m?.id) continue;
      if (isMemberInRecoveryScope(m.id, m)) {
        seen.add(m.id);
        memberIds.push(m.id);
      }
    }
    for (const mid of [...Object.keys(inFlight), ...Object.keys(queues)]) {
      if (seen.has(mid)) continue;
      const m = (chat.members || []).find((x) => x.id === mid) || null;
      if (isMemberInRecoveryScope(mid, m)) {
        seen.add(mid);
        memberIds.push(mid);
      }
    }

    let totalQueued = 0;
    const members = memberIds.map((mid) => {
      const member = (chat.members || []).find((m) => m.id === mid) || null;
      const rt = this._runtimes.get(this._runtimeKey(chat.id, mid)) || null;
      const item = inFlight[mid] || null;
      const q = Array.isArray(queues[mid]) ? queues[mid] : [];
      totalQueued += q.length;
      const rawSnippet =
        item?.batchTaskSummary ||
        item?.triggerPrompt ||
        q[0]?.batchTaskSummary ||
        q[0]?.snippet ||
        q[0]?.triggerPrompt ||
        "";
      const taskSnippet = String(rawSnippet).replace(/\s+/g, " ").trim().slice(0, 140);
      const convId = String(member?.conversationId || item?.conversationId || "").trim();
      return {
        memberId: mid,
        memberLabel: String(member?.label || item?.memberLabel || mid),
        role: String(member?.role || item?.role || "custom"),
        hasConversationId: Boolean(convId),
        lastActivity: String(rt?.lastActivity || item?.lastActivity || ""),
        taskSnippet,
        queuedCount: q.length,
        resumeAttempts: Number(item?.resumeAttempts || 0),
        interruptedAt: Number(item?.interruptedAt || cp.interruptedAt || 0),
      };
    });

    const hasCheckpoint = Object.keys(inFlight).length > 0 || totalQueued > 0;
    if (!hasCheckpoint && status !== "failed" && status !== "resuming") {
      return null;
    }

    return {
      status,
      hasCheckpoint,
      reason: String(cp.reason || ""),
      pauseReason: String(cp.pauseReason || ""),
      interruptedAt: Number(cp.interruptedAt || 0),
      updatedAt: Number(cp.updatedAt || 0),
      resumedAt: Number(cp.resumedAt || 0),
      attempts: Number(cp.attempts || 0),
      maxAttempts: Number(this._config.maxAutoResumeAttempts ?? DEFAULT_MAX_AUTO_RESUME_ATTEMPTS),
      autoResumeEnabled: Boolean(this._config.autoResumeOnStartup !== false),
      totalQueued,
      members,
    };
  }

  _evaluateAutoRecoveryGate(chat, { now = Date.now() } = {}) {
    const cp = chat?.checkpoint;
    if (!cp || chat.status === "archived" || !hasCheckpointWork(cp)) {
      return { allowed: false, pauseReason: "" };
    }
    if (this._config.autoResumeOnStartup === false) {
      return {
        allowed: false,
        pauseReason: "配置已关闭启动自动恢复（collab.autoResumeOnStartup=false），请手动点击继续或丢弃断点",
      };
    }
    const maxAgeMs = Number(this._config.recoveryMaxAgeMs ?? DEFAULT_RECOVERY_MAX_AGE_MS);
    const interruptedAt = Number(cp.interruptedAt || cp.updatedAt || 0);
    if (maxAgeMs > 0 && interruptedAt > 0 && now - interruptedAt > maxAgeMs) {
      const hours = Math.round(maxAgeMs / 3600000);
      return {
        allowed: false,
        pauseReason:
          hours >= 1
            ? `中断断点已超过最大有效期（${hours} 小时），为避免执行过期任务已暂停自动恢复`
            : `中断断点已超过最大有效期（${maxAgeMs}ms），为避免执行过期任务已暂停自动恢复`,
      };
    }
    const maxAttempts = Number(this._config.maxAutoResumeAttempts ?? DEFAULT_MAX_AUTO_RESUME_ATTEMPTS);
    const inFlightItems = Object.values(cp.inFlight || {});
    const maxMemberAttempts = inFlightItems.reduce((acc, it) => Math.max(acc, Number(it?.resumeAttempts || 0)), 0);
    const effectiveAttempts = Math.max(Number(cp.attempts || 0), maxMemberAttempts);
    if (effectiveAttempts >= maxAttempts) {
      return {
        allowed: false,
        pauseReason: `自动恢复已达上限（${effectiveAttempts}/${maxAttempts} 次），已熔断暂停以防循环，请核查现状后手动继续或丢弃`,
      };
    }
    return { allowed: true, pauseReason: "" };
  }

  _buildRecoveryPrompt(chat, member, item, { manual = false, fallbackWithoutResume = false } = {}) {
    const interruptedAtStr = item?.interruptedAt ? new Date(item.interruptedAt).toLocaleString("zh-CN", { hour12: false }) : "刚刚";
    const reason = item?.interruptedReason || chat?.checkpoint?.reason || "应用关闭或重启导致任务中断";
    const itemAttachments = resolveJobAttachments(chat, item, { normalizeAttachments });
    const origTask = appendMissingAttachmentBlocks(String(item?.triggerPrompt || "").trim().slice(0, 4000), chat, itemAttachments, this._attachmentCtx());
    const planSteps = normalizePlanSteps(item?.planSteps || []);
    const workLogSummary = String(item?.workLogSummary || "").trim();
    const lastActivity = String(item?.lastActivity || "").trim();

    const lines = [
      manual ? "【系统断点续传 · 手动触发恢复中断任务】" : "【系统断点续传 · 应用重启后自动恢复中断任务】",
      `- 中断原因：${reason}`,
      `- 中断时间：${interruptedAtStr}`,
      fallbackWithoutResume
        ? "- 会话恢复模式：原会话 --resume 失败，已自动降级为全新会话并注入完整断点上下文"
        : member?.conversationId
          ? `- 会话恢复模式：已复用原会话（--resume ${member.conversationId.slice(0, 12)}）继续上下文`
          : "- 会话恢复模式：中断前尚未建立可复用会话 ID，已基于完整任务摘要与群聊快照续跑",
    ];

    if (origTask) {
      lines.push("", `【原任务（来自「${item?.fromLabel || "我"}」）】`, origTask);
    }

    const progressLines = [];
    if (lastActivity) progressLines.push(`- 中断前最后状态：${lastActivity}`);
    if (planSteps.length > 0) {
      progressLines.push(
        "- 中断前步骤清单：",
        ...planSteps.map((s, idx) => `  ${idx + 1}. [${s.status}] ${s.title}`),
      );
    }
    if (workLogSummary) {
      progressLines.push("- 中断前最近执行的工具/步骤摘要：", workLogSummary);
    }
    if (progressLines.length > 0) {
      lines.push("", "【中断前最后进展】", ...progressLines);
    }

    lines.push(
      "",
      "【关键要求：幂等核查与防循环纪律】",
      "1. 继续执行前，务必先通过只读检查核实中断前最后一步操作是否已经生效（特别是发布/重启服务、构建打包、git commit/push、文件编辑写入、发送外部消息或修改状态等具有副作用的命令）。",
      "2. 严禁盲目重复执行可能再次触发应用关闭或重启的命令（例如 npm run release、重启宿主服务等），避免引发无限重启循环；若该操作已经生效，直接跳到后续验证与汇报步骤。",
      "3. 确认当前真实状态后，仅从尚未完成的剩余步骤继续推进直至完整交付。",
    );

    return lines.join("\n");
  }

  startAutoRecovery({ immediate = false } = {}) {
    if (this._stopped || this._stopping) {
      return { scheduledChatIds: [], pausedChatIds: [] };
    }
    if (this._autoRecoveryStarted) {
      return { scheduledChatIds: [], pausedChatIds: [] };
    }
    this._autoRecoveryStarted = true;

    const now = Date.now();
    const eligibleChatIds = [];
    const pausedChatIds = [];

    for (const chat of this.state.chats || []) {
      if (!chat || chat.status === "archived") continue;
      const cp = chat.checkpoint;
      if (!cp || !hasCheckpointWork(cp)) continue;
      if (cp.status !== "pending") continue;

      const gate = this._evaluateAutoRecoveryGate(chat, { now });
      if (!gate.allowed) {
        cp.status = "paused";
        cp.pauseReason = gate.pauseReason || "自动恢复已暂停";
        cp.updatedAt = now;
        cp.lastRecovery = {
          status: "paused",
          at: now,
          resumedCount: 0,
          reason: cp.reason || "",
          pauseReason: cp.pauseReason,
          error: "",
        };
        pausedChatIds.push(chat.id);
        this._emitChatUpdated(chat, { persist: true });
      } else {
        eligibleChatIds.push(chat.id);
      }
    }

    if (eligibleChatIds.length === 0) {
      return { scheduledChatIds: [], pausedChatIds };
    }

    const runAutoResume = () => {
      this._recoveryTimer = null;
      if (this._stopped || this._stopping) return;
      for (const chatId of eligibleChatIds) {
        if (this._stopped || this._stopping) break;
        const chat = this._getRawChat(chatId);
        if (!chat || chat.status === "archived") continue;
        if (!chat.checkpoint || chat.checkpoint.status !== "pending") continue;
        void this.resumeChatRecovery(chatId, { manual: false }).catch((err) => {
          this.logger.warn?.(`[collab] auto recovery failed for ${chatId}: ${err.message}`);
          const latest = this._getRawChat(chatId);
          if (latest?.checkpoint && !this._stopping && !this._stopped) {
            latest.checkpoint.status = "failed";
            latest.checkpoint.pauseReason = `自动恢复启动失败：${err.message}`;
            latest.checkpoint.updatedAt = Date.now();
            latest.checkpoint.lastRecovery = {
              status: "failed",
              at: Date.now(),
              resumedCount: 0,
              reason: latest.checkpoint.reason || "",
              pauseReason: latest.checkpoint.pauseReason,
              error: String(err.message || ""),
            };
            this._emitChatUpdated(latest, { persist: true });
          }
        });
      }
    };

    const delayMs = immediate ? 0 : Math.max(0, Number(this._config.recoveryStartupDelayMs ?? DEFAULT_RECOVERY_STARTUP_DELAY_MS));
    if (delayMs <= 0) {
      runAutoResume();
    } else {
      this._recoveryTimer = setTimeout(runAutoResume, delayMs);
      this._recoveryTimer.unref?.();
    }

    return { scheduledChatIds: eligibleChatIds, pausedChatIds };
  }

  async resumeChatRecovery(chatId, { manual = false, memberIds = null } = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    if (chat.status === "archived") {
      return { ok: false, error: "已归档对话不支持断点恢复", resumedCount: 0, chat: this._formatChatForApi(chat) };
    }
    const cp = chat.checkpoint;
    if (!cp || !hasCheckpointWork(cp)) {
      return { ok: false, error: "当前对话没有可恢复的中断断点", resumedCount: 0, chat: this._formatChatForApi(chat) };
    }

    const now = Date.now();
    if (!manual) {
      const gate = this._evaluateAutoRecoveryGate(chat, { now });
      if (!gate.allowed) {
        cp.status = "paused";
        cp.pauseReason = gate.pauseReason || "自动恢复已暂停";
        cp.updatedAt = now;
        cp.lastRecovery = {
          status: "paused",
          at: now,
          resumedCount: 0,
          reason: cp.reason || "",
          pauseReason: cp.pauseReason,
          error: "",
        };
        this._emitChatUpdated(chat, { persist: true });
        return { ok: false, paused: true, error: cp.pauseReason, resumedCount: 0, chat: this._formatChatForApi(chat) };
      }
    }

    const requestedSet =
      Array.isArray(memberIds) && memberIds.length > 0
        ? new Set(memberIds.map((x) => String(x || "").trim()).filter(Boolean))
        : null;

    const candidateMemberIds = [];
    const seen = new Set();
    for (const m of chat.members || []) {
      if (!m || m.engine !== "agy") continue;
      if (requestedSet && !requestedSet.has(m.id)) continue;
      const hasInFlight = Boolean(cp.inFlight?.[m.id]);
      const hasQueue = Array.isArray(cp.queues?.[m.id]) && cp.queues[m.id].length > 0;
      if (!hasInFlight && !hasQueue) continue;
      const key = this._runtimeKey(chat.id, m.id);
      if (this._runtimes.get(key)?.busy || this._draining.has(key)) continue;
      seen.add(m.id);
      candidateMemberIds.push(m.id);
    }

    if (candidateMemberIds.length === 0) {
      return {
        ok: false,
        error: "没有可恢复的待续传成员（可能已在运行或目标成员不存在）",
        resumedCount: 0,
        chat: this._formatChatForApi(chat),
      };
    }

    // Rehydrate running parallel dispatch batch(es) into _activeBatches so fan-in barriers fire normally
    if (chat.activeDispatch && chat.activeDispatch.status === "running" && chat.activeDispatch.id) {
      this._activeBatches.set(chat.activeDispatch.id, { chatId: chat.id, batch: chat.activeDispatch });
    } else if (cp.activeBatch && cp.activeBatch.status === "running" && cp.activeBatch.id) {
      chat.activeDispatch = cloneActiveBatchForCheckpoint(cp.activeBatch);
      this._activeBatches.set(chat.activeDispatch.id, { chatId: chat.id, batch: chat.activeDispatch });
    }
    if (Array.isArray(cp.activeBatches)) {
      for (const b of cp.activeBatches) {
        if (!b || b.status !== "running" || !b.id) continue;
        if (this._activeBatches.has(b.id)) continue;
        const cloned = cloneActiveBatchForCheckpoint(b);
        if (cloned) {
          this._activeBatches.set(cloned.id, { chatId: chat.id, batch: cloned });
        }
      }
    }

    if (manual) {
      cp.attempts = 0;
      for (const mid of candidateMemberIds) {
        if (cp.inFlight?.[mid]) cp.inFlight[mid].resumeAttempts = 0;
      }
    } else {
      cp.attempts = Number(cp.attempts || 0) + 1;
    }

    const prevResuming = Array.isArray(cp.resumingMemberIds) ? cp.resumingMemberIds : [];
    cp.resumingMemberIds = [...new Set([...prevResuming, ...candidateMemberIds])];
    cp.status = "resuming";
    cp.pauseReason = "";
    cp.resumedAt = now;
    cp.updatedAt = now;
    cp.lastRecovery = {
      status: "resuming",
      at: now,
      resumedCount: candidateMemberIds.length,
      reason: cp.reason || "",
      pauseReason: "",
      error: "",
    };

    const labels = candidateMemberIds.map((mid) => {
      const m = chat.members.find((x) => x.id === mid);
      return `@${m?.label || mid}`;
    });
    const maxAttempts = Number(this._config.maxAutoResumeAttempts ?? DEFAULT_MAX_AUTO_RESUME_ATTEMPTS);
    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "断点恢复", roleTag: "" },
      text: manual
        ? `已手动触发断点续传，正在恢复 ${labels.join("、")} 的中断任务...`
        : `检测到应用重启前存在未完成任务，正在自动断点续传 ${labels.join("、")}（第 ${cp.attempts}/${maxAttempts} 次）...`,
      level: "info",
      meta: {
        eventType: "collab_recovery_started",
        manual: Boolean(manual),
        memberIds: candidateMemberIds,
        attempts: cp.attempts,
      },
    });

    const scheduledPromises = [];
    const sharedDeferredByCommitKey = new Map();
    for (const mid of candidateMemberIds) {
      const member = chat.members.find((x) => x.id === mid);
      if (!member) continue;
      const inFlightItem = cp.inFlight?.[mid] ? { ...cp.inFlight[mid] } : null;
      const savedQueue = Array.isArray(cp.queues?.[mid]) ? cp.queues[mid].map((j) => ({ ...j })) : [];

      if (inFlightItem?.conversationId && !member.conversationId) {
        member.conversationId = inFlightItem.conversationId;
      }

      // Queue inFlight recovery turn first, followed by saved FIFO queued turns, before starting drain
      // so checkpoint.queues is never transiently wiped between enqueues.
      if (inFlightItem) {
        const nextResumeAttempts = manual ? 0 : Number(inFlightItem.resumeAttempts || 0) + 1;
        const inFlightAttachments = resolveJobAttachments(chat, inFlightItem, { normalizeAttachments });
        const enrichedItem = inFlightAttachments.length ? { ...inFlightItem, attachments: inFlightAttachments } : inFlightItem;
        const recoveryPrompt = this._buildRecoveryPrompt(chat, member, enrichedItem, { manual });
        const p = this._enqueueMemberTurn(chat.id, mid, {
          triggerPrompt: recoveryPrompt,
          originalTriggerPrompt: inFlightItem.triggerPrompt,
          attachments: inFlightAttachments,
          fromLabel: inFlightItem.fromLabel || "系统断点续传",
          ownerEntryId: inFlightItem.ownerEntryId || "",
          replyToForAnswer: inFlightItem.replyToForAnswer || null,
          interrupt: false,
          clearQueue: false,
          isAutoHandoff: Boolean(inFlightItem.isAutoHandoff),
          isVerificationEscalation: Boolean(inFlightItem.isVerificationEscalation),
          modeOverride: inFlightItem.modeOverride || "",
          mrContext: inFlightItem.mrContext || null,
          batchId: inFlightItem.batchId || null,
          batchTaskId: inFlightItem.batchTaskId || "",
          batchTaskSummary: inFlightItem.batchTaskSummary || "",
          isRecoveryTurn: true,
          resumeAttempts: nextResumeAttempts,
          recoveryItem: enrichedItem,
          deferDrain: true,
        });
        p.catch((err) => {
          this.logger.warn?.(`[collab] recovered turn failed for ${chat.id}/${mid}: ${err.message}`);
        });
        scheduledPromises.push(p);
      }

      for (const qItem of savedQueue) {
        const restoredDeferred = restoreDeferredOwnerStateFromCheckpoint(qItem, sharedDeferredByCommitKey);
        const qAttachments = resolveJobAttachments(chat, { ...qItem, deferredOwnerState: restoredDeferred }, { normalizeAttachments });
        const qPrompt = appendMissingAttachmentBlocks(qItem.triggerPrompt, chat, qAttachments, this._attachmentCtx());
        const p = this._enqueueMemberTurn(chat.id, mid, {
          jobId: qItem.id || "",
          queuedAt: Number(qItem.queuedAt || 0),
          triggerPrompt: qPrompt,
          originalTriggerPrompt: qItem.triggerPrompt,
          attachments: qAttachments,
          fromLabel: qItem.fromLabel || "我",
          ownerEntryId: qItem.ownerEntryId || "",
          replyToForAnswer: qItem.replyToForAnswer || null,
          interrupt: false,
          clearQueue: false,
          delivery: normalizeQueueDeliveryMode(qItem.delivery),
          deferredOwnerState: restoredDeferred,
          isAutoHandoff: Boolean(qItem.isAutoHandoff),
          isVerificationEscalation: Boolean(qItem.isVerificationEscalation),
          modeOverride: qItem.modeOverride || "",
          mrContext: qItem.mrContext || null,
          batchId: qItem.batchId || null,
          batchTaskId: qItem.batchTaskId || "",
          batchTaskSummary: qItem.batchTaskSummary || "",
          isRecoveryTurn: false,
          resumeAttempts: 0,
          deferDrain: true,
        });
        p.catch((err) => {
          this.logger.warn?.(`[collab] recovered queued turn failed for ${chat.id}/${mid}: ${err.message}`);
        });
        scheduledPromises.push(p);
      }

      void this._drainMemberQueue(chat.id, mid);
    }

    return {
      ok: true,
      resumedCount: candidateMemberIds.length,
      chat: this._formatChatForApi(chat),
      _promises: scheduledPromises,
    };
  }

  async discardChatRecovery(chatId, { reason = "" } = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }

    const now = Date.now();
    const cleanReason = String(reason || "").trim().slice(0, 200);
    const abortReason = cleanReason ? `已丢弃中断断点：${cleanReason}` : "已丢弃中断断点";
    const cp = chat.checkpoint && typeof chat.checkpoint === "object" ? chat.checkpoint : null;

    // 1. Collect actively resuming members so their in-flight turns & queues are cleanly aborted
    const resumingTargetIds = [];
    const seenTargets = new Set();
    if (cp && cp.status === "resuming") {
      const candidates =
        Array.isArray(cp.resumingMemberIds) && cp.resumingMemberIds.length > 0
          ? cp.resumingMemberIds
          : [...Object.keys(cp.inFlight || {}), ...Object.keys(cp.queues || {})];
      for (const mid of candidates) {
        if (!mid || seenTargets.has(mid)) continue;
        const m = (chat.members || []).find((x) => x.id === mid && x.engine === "agy");
        if (!m) continue;
        seenTargets.add(mid);
        resumingTargetIds.push(mid);
      }
    }

    // 2. Abort associated running activeDispatch & checkpoint batches BEFORE aborting turns so abortMemberTurn
    //    never triggers _finalizeBatch (which would mark partial_failed or wake moderator).
    const abortBatchObj = (batchObj) => {
      if (!batchObj || batchObj.status !== "running") return;
      batchObj.notifyOnAllDone = false;
      batchObj.status = "aborted";
      batchObj.completedAt = now;
      for (const t of batchObj.tasks || []) {
        if (t.status === "running") {
          t.status = "aborted";
          t.finishedAt = now;
          t.resultSnippet = cleanReason || "已丢弃中断断点";
        }
      }
      if (batchObj.id) {
        this._activeBatches.delete(batchObj.id);
      }
    };
    const checkpointBatchIds = new Set();
    if (cp?.activeBatch?.id) checkpointBatchIds.add(cp.activeBatch.id);
    for (const b of cp?.activeBatches || []) {
      if (b?.id) checkpointBatchIds.add(b.id);
    }
    for (const item of Object.values(cp?.inFlight || {})) {
      if (item?.batchId) checkpointBatchIds.add(item.batchId);
    }
    for (const q of Object.values(cp?.queues || {})) {
      if (Array.isArray(q)) {
        for (const j of q) {
          if (j?.batchId) checkpointBatchIds.add(j.batchId);
        }
      }
    }
    if (chat.activeDispatch && chat.activeDispatch.status === "running") {
      abortBatchObj(chat.activeDispatch);
    }
    for (const bid of checkpointBatchIds) {
      const entry = this._activeBatches.get(bid);
      if (entry && entry.chatId === chat.id) {
        abortBatchObj(entry.batch);
      }
    }

    // 3. Synchronously clear queues & mark aborted on all resuming targets before any await
    //    so no queued follow-up task can dequeue while sessions are shutting down.
    for (const mid of resumingTargetIds) {
      const key = this._runtimeKey(chatId, mid);
      const q = this._queues.get(key);
      if (Array.isArray(q) && q.length > 0) {
        const dropped = q.splice(0, q.length);
        for (const j of dropped) {
          try {
            j.resolve?.({ aborted: true, cleared: true, discarded: true });
          } catch {}
        }
      }
      this._queues.delete(key);
      const rt = this._runtimes.get(key);
      if (rt) {
        rt.aborted = true;
      }
    }

    // 4. Abort active in-flight sessions for all resuming members
    for (const mid of resumingTargetIds) {
      const key = this._runtimeKey(chatId, mid);
      const rt = this._runtimes.get(key);
      if (this._sessions.get(key) || rt?.busy || rt?.inTurn) {
        await this.abortMemberTurn(chatId, mid, abortReason, { clearQueue: true });
      }
    }

    const latestChat = this._getRawChat(chatId);
    if (!latestChat) {
      return { discarded: true, chat: null };
    }

    // 5. Clear discarded recovery checkpoint while preserving any unrelated live running turns
    const preservedLiveInFlight = {};
    const preservedLiveQueues = {};
    if (latestChat.checkpoint && typeof latestChat.checkpoint === "object") {
      for (const [mid, item] of Object.entries(latestChat.checkpoint.inFlight || {})) {
        if (seenTargets.has(mid)) continue;
        const rt = this._runtimes.get(this._runtimeKey(chatId, mid));
        if (item && Number(item.interruptedAt || 0) === 0 && rt?.busy) {
          preservedLiveInFlight[mid] = item;
        }
      }
      for (const [mid, q] of Object.entries(latestChat.checkpoint.queues || {})) {
        if (seenTargets.has(mid)) continue;
        const memQ = this._queues.get(this._runtimeKey(chatId, mid));
        if (Array.isArray(memQ) && memQ.length > 0 && Array.isArray(q) && q.length > 0) {
          preservedLiveQueues[mid] = q;
        }
      }
    }

    const hasPreservedLive =
      Object.keys(preservedLiveInFlight).length > 0 || Object.keys(preservedLiveQueues).length > 0;
    if (hasPreservedLive) {
      latestChat.checkpoint = {
        version: 1,
        status: "live",
        reason: "",
        pauseReason: "",
        interruptedAt: 0,
        updatedAt: Date.now(),
        resumedAt: 0,
        attempts: 0,
        inFlight: preservedLiveInFlight,
        queues: preservedLiveQueues,
        activeBatch: null,
        activeBatches: [],
        resumingMemberIds: [],
        lastRecovery: null,
      };
      this._syncCheckpointActiveBatch(latestChat, latestChat.checkpoint);
    } else {
      latestChat.checkpoint = null;
    }

    for (const m of latestChat.members || []) {
      if (m.engine === "agy" && (m.status === "interrupted" || seenTargets.has(m.id))) {
        const rt = this._runtimes.get(this._runtimeKey(chatId, m.id));
        if (!rt?.busy) m.status = "idle";
      }
    }

    this._appendTimeline(latestChat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "断点恢复", roleTag: "" },
      text: `已丢弃未完成任务断点${cleanReason ? `（${cleanReason}）` : ""}，相关成员已重置为空闲状态。`,
      level: "warn",
      meta: {
        eventType: "collab_recovery_discarded",
        reason: cleanReason,
        abortedMemberIds: resumingTargetIds,
      },
    });

    return {
      discarded: true,
      chat: this._formatChatForApi(latestChat),
    };
  }

  _captureShutdownCheckpointForChat(chat, { now = Date.now(), reason = "应用关闭或重启导致任务中断" } = {}) {
    if (!chat || chat.status === "archived") return false;
    const prevCp = chat.checkpoint && typeof chat.checkpoint === "object" ? chat.checkpoint : null;
    const nextInFlight = {};
    const nextQueues = {};
    let hasNewlyInterrupted = false;
    let hasPreservedPending = false;

    for (const member of chat.members || []) {
      if (!member || member.engine !== "agy") continue;
      const key = this._runtimeKey(chat.id, member.id);
      const rt = this._runtimes.get(key) || null;
      const session = this._sessions.get(key) || null;
      const memQueue = this._queues.get(key);
      const prevInFlight = prevCp?.inFlight?.[member.id] || null;
      const prevQueue = Array.isArray(prevCp?.queues?.[member.id]) ? prevCp.queues[member.id] : [];

      const latestConvId = String(session?.conversationId || member.conversationId || prevInFlight?.conversationId || "").trim();
      if (latestConvId && member.conversationId !== latestConvId) {
        member.conversationId = latestConvId;
      }

      const isRunning = Boolean(rt?.busy || rt?.inTurn || member.status === "running");
      if (isRunning) {
        const liveWorkLog = Array.isArray(rt?.liveWorkLog) && rt.liveWorkLog.length > 0 ? rt.liveWorkLog : [];
        const livePlanSteps = Array.isArray(rt?.planSteps) && rt.planSteps.length > 0 ? rt.planSteps : prevInFlight?.planSteps || [];
        const prevAtts = normalizeAttachments(prevInFlight?.attachments);
        nextInFlight[member.id] = {
          memberId: member.id,
          memberLabel: member.label,
          role: member.role,
          triggerPrompt: String(prevInFlight?.triggerPrompt || member.currentTask || ""),
          fromLabel: String(prevInFlight?.fromLabel || "我"),
          ownerEntryId: String(prevInFlight?.ownerEntryId || ""),
          ...(prevAtts.length ? { attachments: prevAtts } : {}),
          replyToForAnswer: prevInFlight?.replyToForAnswer || null,
          isAutoHandoff: Boolean(prevInFlight?.isAutoHandoff),
          isVerificationEscalation: Boolean(prevInFlight?.isVerificationEscalation),
          modeOverride: String(prevInFlight?.modeOverride || ""),
          mrContext: prevInFlight?.mrContext || null,
          batchId: prevInFlight?.batchId || rt?.activeBatchId || null,
          batchTaskId: String(prevInFlight?.batchTaskId || rt?.activeTaskId || ""),
          batchTaskSummary: normalizeCurrentTask(prevInFlight?.batchTaskSummary || member.currentTask),
          conversationId: latestConvId,
          startedAt: Number(prevInFlight?.startedAt || rt?.startedAt || now),
          lastActivity: String(rt?.lastActivity || prevInFlight?.lastActivity || "").slice(0, 240),
          planSteps: normalizePlanSteps(livePlanSteps),
          workLogSummary:
            liveWorkLog.length > 0 ? buildWorkLogSummaryForCheckpoint(liveWorkLog) : String(prevInFlight?.workLogSummary || ""),
          workLogTail:
            liveWorkLog.length > 0
              ? serializeWorkLogTailForCheckpoint(liveWorkLog)
              : serializeWorkLogTailForCheckpoint(prevInFlight?.workLogTail || []),
          verifyAttempts: Math.max(0, Number(prevInFlight?.verifyAttempts || 0)),
          resumeAttempts: Math.max(0, Number(prevInFlight?.resumeAttempts || 0)),
          interruptedAt: now,
          interruptedReason: reason,
        };
        member.status = "interrupted";
        hasNewlyInterrupted = true;
      } else if (prevInFlight && (prevCp?.status === "pending" || prevCp?.status === "paused" || prevCp?.status === "failed")) {
        nextInFlight[member.id] = {
          ...prevInFlight,
          conversationId: latestConvId || prevInFlight.conversationId || "",
        };
        member.status = "interrupted";
        hasPreservedPending = true;
      }

      if (Array.isArray(memQueue) && memQueue.length > 0) {
        nextQueues[member.id] = memQueue.map(serializeQueuedJobForCheckpoint).filter(Boolean);
        if (!isRunning) member.status = "interrupted";
        hasNewlyInterrupted = true;
      } else if (
        prevQueue.length > 0 &&
        (prevCp?.status === "pending" || prevCp?.status === "paused" || prevCp?.status === "failed")
      ) {
        nextQueues[member.id] = prevQueue.map(serializeQueuedJobForCheckpoint).filter(Boolean);
        member.status = "interrupted";
        hasPreservedPending = true;
      }
    }

    if (!hasNewlyInterrupted) {
      if (hasPreservedPending) {
        this._persistChat(chat);
      }
      return false;
    }

    const runningBatches = this._getRunningBatchesForChat(chat);
    const mergedBatches = new Map();
    for (const b of prevCp?.activeBatches || []) {
      if (b?.id && b.status === "running") {
        mergedBatches.set(b.id, cloneActiveBatchForCheckpoint(b));
      }
    }
    for (const b of runningBatches) {
      if (b?.id && b.status === "running") {
        mergedBatches.set(b.id, cloneActiveBatchForCheckpoint(b));
      }
    }

    chat.checkpoint = {
      version: 1,
      status: "pending",
      reason,
      pauseReason: "",
      interruptedAt: now,
      updatedAt: now,
      resumedAt: Number(prevCp?.resumedAt || 0),
      attempts: Math.max(0, Number(prevCp?.attempts || 0)),
      inFlight: nextInFlight,
      queues: nextQueues,
      activeBatch:
        chat.activeDispatch?.status === "running"
          ? cloneActiveBatchForCheckpoint(chat.activeDispatch)
          : cloneActiveBatchForCheckpoint(prevCp?.activeBatch),
      activeBatches: [...mergedBatches.values()].filter(Boolean),
      resumingMemberIds: [],
      lastRecovery: prevCp?.lastRecovery || null,
    };

    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "系统", roleTag: "" },
      text: "应用正在关闭或重启，已保存运行中断点，下次启动后将自动恢复",
      level: "info",
      meta: {
        eventType: "collab_checkpoint_saved",
        interruptedAt: now,
        reason,
        memberIds: Object.keys(nextInFlight),
        queuedCount: countCheckpointQueued(chat.checkpoint),
      },
    });
    this._persistChat(chat);
    return true;
  }

  // MARK: - Permission Governance, Checkpoints, Fork, Compact & Automation

  setPermissionMode(chatId, mode) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    const cleanMode = String(mode || "").trim().toLowerCase();
    if (!PERMISSION_MODES.includes(cleanMode)) {
      const err = new Error(`无效的权限模式: ${mode}（仅支持 readonly | safe_auto | full_auto）`);
      err.statusCode = 400;
      throw err;
    }
    const previousMode = normalizePermissionMode(chat.permissionMode, "full_auto");
    chat.permissionMode = cleanMode;
    chat.updatedAt = Date.now();
    if (previousMode !== cleanMode) {
      applyModeChangeToPendingApprovals(this, chat, cleanMode, previousMode);
      this._recycleIdleChatSessions(chat);
    }
    this._persistChat(chat, { urgent: true });
    this._emit("permission_mode_changed", { chatId: chat.id, mode: cleanMode, previousMode });
    this._emitChatMetaDelta(chat, { permissionMode: cleanMode }, chat.updatedAt);
    const formatted = this._formatChatForApi(chat);
    this._emit("chat_updated", { chat: formatted, legacyOnly: true });
    return { ok: true, mode: cleanMode, chat: formatted };
  }

  getPermissionState(chatId) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    const mode = normalizePermissionMode(chat.permissionMode, "full_auto");
    const pending = this.permissionGuard ? this.permissionGuard.listPending(chat.id) : [];
    const rules = this.permissionGuard
      ? this.permissionGuard.getSessionRules(chat.id)
      : { allowRules: [], denyRules: [] };
    return {
      mode,
      pending,
      sessionAllowRules: rules.allowRules || [],
      sessionDenyRules: rules.denyRules || [],
    };
  }

  decidePermission(chatId, reqId, { decision = "deny", rememberRule = null } = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    if (!this.permissionGuard) {
      const err = new Error("权限审批守卫未启用");
      err.statusCode = 503;
      throw err;
    }
    this._lastGuardDecidedReqId = "";
    const resolved = this.permissionGuard.decideApproval(chat.id, reqId, {
      decision,
      rememberRule,
    });
    const formatted = this._formatChatForApi(chat);
    if (this._lastGuardDecidedReqId !== String(reqId || "")) {
      this._emit("permission_decided", {
        chatId: chat.id,
        reqId: String(reqId || ""),
        decision: resolved.decision,
        allowed: resolved.allowed,
        result: resolved,
      });
      this._emitChatMetaDelta(
        chat,
        {
          pendingApprovals: formatted.pendingApprovals,
          pendingPermissions: formatted.pendingPermissions,
        },
        chat.updatedAt,
      );
      this._emit("chat_updated", { chat: formatted, legacyOnly: true });
    }
    return { ok: true, resolved, chat: formatted };
  }

  listCheckpoints(chatId) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    if (!this.checkpointManager) return Array.isArray(chat.checkpoints) ? [...chat.checkpoints] : [];
    return this.checkpointManager.listCheckpoints(chat.id);
  }

  async rewindChat(chatId, opts = {}) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    const rawScope = String(opts?.scope || opts?.mode || "both").trim().toLowerCase();
    const cleanScope = rawScope === "conversation" ? "chat" : rawScope;
    if (!["code", "chat", "both"].includes(cleanScope)) {
      const err = new Error(`无效的回滚范围 scope: ${opts?.scope || opts?.mode}（仅支持 code | chat | both）`);
      err.statusCode = 400;
      throw err;
    }

    const cleanCpId = String(opts?.checkpointId || "").trim();
    const cleanMsgId = String(opts?.messageId || "").trim();

    // Ensure any in-flight async pre-turn snapshots settle before lookup/rewind
    if (this.asyncCheckpointScheduler && typeof this.asyncCheckpointScheduler.waitPending === "function") {
      await this.asyncCheckpointScheduler.waitPending(chat.id, "", 10_000).catch(() => {});
    }

    let cp = null;
    if (cleanScope === "code" || cleanScope === "both") {
      if (!cleanCpId) {
        const err = new Error("缺少 checkpointId 参数");
        err.statusCode = 400;
        throw err;
      }
      if (!this.checkpointManager) {
        const err = new Error("快照管理器不可用");
        err.statusCode = 503;
        throw err;
      }
      cp = this.checkpointManager.getCheckpoint(chat.id, cleanCpId);
      if (!cp) {
        const err = new Error(`快照不存在: ${cleanCpId}`);
        err.statusCode = 404;
        throw err;
      }
    } else {
      if (!cleanCpId && !cleanMsgId) {
        const err = new Error("缺少 checkpointId 或 messageId 参数");
        err.statusCode = 400;
        throw err;
      }
      if (cleanCpId) {
        if (!this.checkpointManager) {
          const err = new Error("快照管理器不可用");
          err.statusCode = 503;
          throw err;
        }
        cp = this.checkpointManager.getCheckpoint(chat.id, cleanCpId);
        if (!cp) {
          const err = new Error(`快照不存在: ${cleanCpId}`);
          err.statusCode = 404;
          throw err;
        }
      }
    }

    const initialTimeline = Array.isArray(chat.timeline) ? chat.timeline : [];
    if (cleanScope === "chat" && !cp && cleanMsgId) {
      const hasTargetMsg = initialTimeline.some((m) => m && m.id === cleanMsgId);
      if (!hasTargetMsg) {
        const err = new Error(`消息不存在: ${cleanMsgId}`);
        err.statusCode = 404;
        throw err;
      }
    }

    const targetDesc = cp ? `快照 ${cp.id}` : `消息 ${cleanMsgId}`;

    // Abort any running turns in this chat before modifying files or timeline
    for (const m of chat.members || []) {
      if (m.engine !== "agy") continue;
      const key = this._runtimeKey(chat.id, m.id);
      if (this._runtimes.get(key)?.busy || this._runtimes.get(key)?.inTurn || (this._queues.get(key)?.length || 0) > 0) {
        await this.abortMemberTurn(chat.id, m.id, `回滚至${targetDesc}`, { clearQueue: true }).catch(() => {});
      }
    }

    let backupCheckpoint = null;
    if (cleanScope === "code" || cleanScope === "both") {
      const rewindRes = await this.checkpointManager.rewindCode(chat.id, cleanCpId);
      backupCheckpoint = rewindRes.backupCheckpoint || null;
      const latestCps = this.checkpointManager.listCheckpoints(chat.id);
      chat.checkpoints = latestCps.slice(0, 50).map((item) => ({
        id: item.id,
        memberId: item.memberId,
        memberLabel: item.memberLabel,
        messageId: item.messageId,
        summary: item.summary,
        branch: item.branch,
        changedFilesCount: item.changedFilesCount,
        canRewind: item.canRewind,
        kind: item.kind,
        createdAt: item.createdAt,
      }));
    }

    let truncatedCount = 0;
    if (cleanScope === "chat" || cleanScope === "both") {
      const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
      let cutLen = timeline.length;
      let foundCut = false;
      let cutoffTs = Number(cp?.createdAt || 0);
      const targetMsgId = cleanMsgId || String(cp?.messageId || "").trim();

      if (targetMsgId) {
        const msgIdx = timeline.findIndex((m) => m && m.id === targetMsgId);
        if (msgIdx >= 0) {
          cutLen = msgIdx + 1;
          foundCut = true;
          if (!cutoffTs && timeline[msgIdx]?.ts) {
            cutoffTs = Number(timeline[msgIdx].ts);
          }
        }
      }
      if (!foundCut && cp) {
        const linkedIdx = timeline.findIndex((m) => m && m.checkpointId === cp.id);
        if (linkedIdx >= 0) {
          cutLen = linkedIdx;
        } else if (cp.createdAt) {
          const byTs = timeline.filter((m) => Number(m?.ts || 0) <= Number(cp.createdAt));
          cutLen = byTs.length;
        }
      }

      truncatedCount = Math.max(0, timeline.length - cutLen);
      chat.timeline = timeline.slice(0, cutLen);
      const newLastMsgId = chat.timeline[chat.timeline.length - 1]?.id || "";
      chat.checkpoint = null;
      if (cutoffTs > 0) {
        chat.pendingQuestions = (chat.pendingQuestions || []).filter(
          (q) => Number(q?.createdAt || 0) <= cutoffTs,
        );
      }

      for (const m of chat.members || []) {
        if (m.engine !== "agy") continue;
        const key = this._runtimeKey(chat.id, m.id);
        const s = this._sessions.get(key);
        if (s) {
          this._sessions.delete(key);
          await this._closeOrReleaseSessionAndWait(s, {
            conversationId: m.conversationId,
            reusable: false,
            immediate: true,
          });
        }
        this._dropWarmSessionForMember(m);
        this._resetMemberPromptState(key, m);
        m.conversationId = "";
        m.lastSeenMsgId = newLastMsgId;
        m.status = "idle";
        const rt = this._runtimes.get(key);
        if (rt) {
          rt.planSteps = [];
          rt.progress = null;
          rt.verification = null;
          rt.liveUsage = null;
        }
      }
    }

    const backupCheckpointId = backupCheckpoint?.id || "";
    const scopeLabel = cleanScope === "code" ? "仅工作区代码" : cleanScope === "chat" ? "仅对话历史" : "代码与对话历史";
    this._appendTimeline(chat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "快照回滚", roleTag: "" },
      text: `已执行回滚（${scopeLabel}）至${targetDesc}${backupCheckpointId ? `（回滚前已自动创建安全备份 ${backupCheckpointId}）` : ""}`,
      meta: {
        eventType: "chat_rewound",
        ...(cp ? { checkpointId: cp.id } : {}),
        ...(cleanMsgId ? { messageId: cleanMsgId } : cp?.messageId ? { messageId: cp.messageId } : {}),
        scope: cleanScope,
        ...(backupCheckpointId ? { backupCheckpointId } : {}),
      },
    });
    const formatted = this._formatChatForApi(chat);
    this._emit("chat_rewound", {
      chatId: chat.id,
      scope: cleanScope,
      checkpoint: cp,
      backupCheckpoint,
      backupCheckpointId,
      chat: formatted,
    });
    return {
      ok: true,
      scope: cleanScope,
      checkpoint: cp,
      backupCheckpoint,
      backupCheckpointId,
      truncatedCount,
      chat: formatted,
    };
  }

  forkChat(chatId, opts = {}) {
    const sourceChat = this._getRawChat(chatId);
    if (!sourceChat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }

    const messageId = String(opts?.messageId || opts?.upToMessageId || "").trim();
    const title = String(opts?.title || opts?.newTitle || "").trim();
    const forkData = buildForkChatData(sourceChat, { messageId, title });
    const now = Date.now();
    const newChatId = this._nextId("chat");
    const existingDomains = this._collectActivePreviewDomains();
    const previewDomain = buildDefaultPreviewDomain(
      { id: newChatId, title: forkData.title },
      { domainSuffix: this._config.previewDomainSuffix, existingDomains },
    );

    const forkedMembers = (forkData.members || []).map((m) => ({
      ...m,
      provider: m.engine === "agy" ? normalizeProviderId(m.provider) : String(m.provider || ""),
      lastUsage: null,
      cumulativeUsage: null,
      compactedSummary: "",
      injectedCapabilityPacks: [],
      injectedMemoryIds: [],
      conversationId: "",
      status: "idle",
    }));
    if (!forkedMembers.some((m) => m.role === "moderator")) {
      forkedMembers.unshift(this._createModeratorMember());
    }

    const forkedChat = {
      id: newChatId,
      title: forkData.title,
      status: "active",
      pinned: false,
      pinnedAt: 0,
      workspaceId: String(forkData.workspaceId || ""),
      defaultCwd: String(forkData.defaultCwd || ""),
      provider: normalizeProviderId(sourceChat.provider),
      permissionMode: normalizePermissionMode(forkData.permissionMode || sourceChat.permissionMode, "full_auto"),
      previewDomain,
      worktree: null,
      linkedSession: null,
      scaling: normalizeScalingOverride(forkData.scaling),
      activeDispatch: null,
      checkpoint: null,
      checkpoints: [],
      unreadCount: 0,
      createdAt: now,
      updatedAt: now,
      members: forkedMembers,
      timeline: Array.isArray(forkData.timeline) ? forkData.timeline : [],
      resources: Array.isArray(forkData.resources) ? forkData.resources : [],
      pendingQuestions: [],
      questionHistory: [],
      injectedMemories: [],
      forkedFrom: forkData.forkedFrom,
    };

    this.state.chats.unshift(forkedChat);
    this.state.chats.sort(compareChatsDesc);
    this._chatById.set(forkedChat.id, forkedChat);

    this._appendTimeline(forkedChat, {
      kind: "system",
      sender: { memberId: "system", role: "system", label: "会话分叉", roleTag: "" },
      text: `已从对话「${sourceChat.title}」分叉创建新对话（保留 ${forkData.forkedFrom?.messageCount || forkedChat.timeline.length} 条历史消息，所有成员上下文将独立延续）`,
      meta: {
        eventType: "chat_forked",
        forkedFrom: forkData.forkedFrom,
      },
    });

    const formatted = this._formatChatForApi(forkedChat);
    this._emit("chat_forked", {
      sourceChatId: sourceChat.id,
      chat: formatted,
      summary: this._formatChatForApi(forkedChat, { includeTimeline: false }),
    });
    return { ok: true, chat: formatted };
  }

  _shouldAutoCompactAfterTurn(chat, member, turnUsage, { now = this._now() } = {}) {
    if (this._stopping || this._stopped) {
      return { shouldCompact: false, reason: "stopping" };
    }
    const cfg = this.getAutoCompactConfig();
    if (cfg.enabled !== true) {
      return { shouldCompact: false, reason: "disabled" };
    }
    if (!chat || !this._isChatLive(chat) || chat.status === "archived") {
      return { shouldCompact: false, reason: "chat_not_live" };
    }
    if (!member || member.engine !== "agy") {
      return { shouldCompact: false, reason: "unsupported_engine" };
    }
    if (!Array.isArray(chat.members) || !chat.members.some((m) => m.id === member.id)) {
      return { shouldCompact: false, reason: "member_removed" };
    }
    const key = this._runtimeKey(chat.id, member.id);
    const rt = this._runtimes.get(key) || null;
    if (rt?.aborted) {
      return { shouldCompact: false, reason: "aborted" };
    }
    if (rt?.compacting || this._activeCompacts.has(key)) {
      return { shouldCompact: false, reason: "already_compacting" };
    }
    if (!member.lastUsage) {
      return { shouldCompact: false, reason: "already_reset" };
    }
    if (!turnUsage || typeof turnUsage !== "object") {
      return { shouldCompact: false, reason: "no_turn_usage" };
    }
    if (turnUsage.contextUsageReliable === false) {
      return { shouldCompact: false, reason: "unreliable_usage" };
    }
    const contextTokens = Number(turnUsage.contextTokens || 0);
    const contextWindowMax = Number(turnUsage.contextWindowMax || 0);
    const contextUsagePct = Number(turnUsage.contextUsagePct || 0);
    if (!(contextTokens > 0 && contextWindowMax > 0)) {
      return { shouldCompact: false, reason: "missing_context_metrics" };
    }
    if (contextTokens > contextWindowMax * AUTO_COMPACT_CONTEXT_SANITY_MULTIPLIER) {
      this.logger.warn?.(
        `[collab] auto-compact skipped due to anomalous contextTokens (${chat.id}/${member.label}: ${contextTokens} > ${contextWindowMax} * ${AUTO_COMPACT_CONTEXT_SANITY_MULTIPLIER})`,
      );
      return { shouldCompact: false, reason: "context_tokens_exceeds_sanity_cap" };
    }
    if (contextUsagePct < cfg.thresholdPct) {
      return { shouldCompact: false, reason: "below_threshold" };
    }
    if (rt && rt.turnSeq > 0 && rt.lastAutoCompactTurnSeq === rt.turnSeq) {
      return { shouldCompact: false, reason: "same_turn" };
    }
    if (rt && rt.lastAutoCompactAttemptAt > 0 && cfg.cooldownMs > 0 && now - rt.lastAutoCompactAttemptAt < cfg.cooldownMs) {
      return { shouldCompact: false, reason: "cooldown" };
    }
    const pctRounded = Math.round(contextUsagePct);
    return {
      shouldCompact: true,
      reason: `水位 ${pctRounded}% 达到阈值 ${cfg.thresholdPct}%`,
      thresholdPct: cfg.thresholdPct,
      usagePct: contextUsagePct,
    };
  }

  async compactMemberContext(
    chatId,
    { memberId = "", reason = "", mode = "manual", triggerUsage = null, _fromDrainLoop = false } = {},
  ) {
    const chat = this._getRawChat(chatId);
    if (!chat) {
      const err = new Error(`协作对话不存在: ${chatId}`);
      err.statusCode = 404;
      throw err;
    }
    const cleanMemberId = String(memberId || "").trim();
    const member = cleanMemberId
      ? chat.members.find((m) => m.id === cleanMemberId)
      : chat.members.find((m) => m.role === "moderator") || chat.members.find((m) => m.engine === "agy");
    if (!member) {
      const err = new Error(`成员不存在: ${cleanMemberId || "moderator"}`);
      err.statusCode = 404;
      throw err;
    }
    if (member.engine !== "agy") {
      const err = new Error("仅支持压缩 AI 角色成员上下文");
      err.statusCode = 400;
      throw err;
    }

    const normalizedMode = mode === "auto" ? "auto" : "manual";
    const key = this._runtimeKey(chat.id, member.id);
    const existingCompact = this._activeCompacts.get(key);
    if (existingCompact?.promise) {
      const sharedRes = await existingCompact.promise;
      return {
        ...sharedRes,
        coalesced: true,
        requestedMode: normalizedMode,
        mode: existingCompact.mode,
        chat: this._formatChatForApi(chat),
      };
    }

    const startedAt = this._now();
    const rt = this._getRuntime(chat.id, member.id);
    const startResetEpoch = Number(rt.resetEpoch || 0);
    if (normalizedMode === "auto") {
      rt.lastAutoCompactAttemptAt = startedAt;
      if (rt.turnSeq > 0) rt.lastAutoCompactTurnSeq = rt.turnSeq;
    }
    rt.compacting = true;
    rt.compactingMode = normalizedMode;
    rt.compactingStartedAt = startedAt;
    rt.lastActivity =
      normalizedMode === "auto"
        ? `${member.label} 正在自动压缩上下文...`
        : `${member.label} 正在压缩上下文...`;

    let resolveCompact;
    let rejectCompact;
    const compactPromise = new Promise((resolve, reject) => {
      resolveCompact = resolve;
      rejectCompact = reject;
    });
    const compactEntry = {
      mode: normalizedMode,
      startedAt,
      resetEpoch: startResetEpoch,
      promise: compactPromise,
    };
    this._activeCompacts.set(key, compactEntry);

    (async () => {
      let lockCleared = false;
      const isResetOrStale = () => {
        const latestRt = this._runtimes.get(key);
        const currentEpoch = Number(latestRt?.resetEpoch || 0);
        const stillMember = Array.isArray(chat.members) && chat.members.some((m) => m.id === member.id);
        return currentEpoch !== startResetEpoch || !stillMember;
      };
      const clearCompactingState = () => {
        if (lockCleared) return;
        lockCleared = true;
        const ownsLock = this._activeCompacts.get(key) === compactEntry;
        if (ownsLock) {
          this._activeCompacts.delete(key);
          const curRt = this._runtimes.get(key);
          if (curRt) {
            curRt.compacting = false;
            curRt.compactingMode = "";
            curRt.compactingStartedAt = 0;
            if (!curRt.busy && !curRt.inTurn) {
              curRt.lastActivity = "";
            }
          }
        }
      };

      try {
        this._emitChatUpdated(chat, { persist: false });
        this._emit("context_compacting", {
          chatId: chat.id,
          memberId: member.id,
          memberLabel: member.label,
          mode: normalizedMode,
          compacting: true,
          startedAt,
          ...(triggerUsage ? { triggerUsage } : {}),
        });

        const curRtBeforeAbort = this._runtimes.get(key);
        if (!_fromDrainLoop && (curRtBeforeAbort?.busy || curRtBeforeAbort?.inTurn)) {
          await this.abortMemberTurn(chat.id, member.id, "执行上下文压缩 (/compact)", { clearQueue: false }).catch(
            () => {},
          );
        }

        if (this._stopping || this._stopped || !this._isChatLive(chat) || isResetOrStale()) {
          const wasReset = isResetOrStale();
          clearCompactingState();
          return {
            ok: false,
            aborted: true,
            ...(wasReset ? { reset: true } : {}),
            mode: normalizedMode,
            memberId: member.id,
            summary: "",
            chat: this._isChatLive(chat) ? this._formatChatForApi(chat) : null,
          };
        }

        const compactPrompt = buildCompactPrompt(chat, member);
        const memberProvider = normalizeProviderId(member.provider);
        const effectiveCwd = this.getEffectiveCwd(chat, member);
        const effectiveModel = this.getEffectiveModel(member, chat);
        const memberContextWindowMax = this._resolveMemberContextWindowMax(member, chat, effectiveModel);

        let summary = "";
        let usedFallbackSummary = false;
        let compactSession = null;
        try {
          if (memberProvider !== DEFAULT_PROVIDER_ID) {
            const providerRuntime = this._resolveProviderRuntimeOverrides(memberProvider);
            const memberEnv = this._buildMemberEnv(chat, member);
            if (memberProvider === "codex" && providerRuntime.codexHome) {
              memberEnv.CODEX_HOME = providerRuntime.codexHome;
            }
            const effectiveAddDirs = this.getEffectiveAddDirs(chat, member, effectiveCwd);
            const canonicalBin = resolveCanonicalProviderBin(memberProvider, {
              bin: providerRuntime.bin,
              env: memberEnv,
            });
            const res = await this.providerRegistry.run({
              provider: memberProvider,
              prompt: compactPrompt,
              cwd: effectiveCwd,
              addDirs: effectiveAddDirs,
              model: effectiveModel,
              effort: member.effort || "",
              permissionMode: "readonly", permissionProfile: resolveMemberPermissionProfile(member),
              resumeId: String(member.conversationId || "").trim(),
              contextWindowMax: memberContextWindowMax,
              ...(canonicalBin ? { bin: canonicalBin } : {}),
              env: memberEnv,
              sessionPoolManager: this.sessionPoolManager || undefined,
              timeoutMs: Math.min(120_000, this._config.turnTimeoutMs || 120_000),
              idleTimeoutMs: Math.min(120_000, this._config.idleTimeoutMs || 120_000),
            });
            summary = String(res?.response ?? res?.text ?? "").trim();
          } else {
            compactSession = this._ensureMemberSession(chat, member);
            const res = await compactSession.sendTurn(compactPrompt, Math.min(120_000, this._config.turnTimeoutMs || 120_000), {
              idleTimeoutMs: Math.min(120_000, this._config.idleTimeoutMs || 120_000),
            });
            summary = String(res?.response ?? res?.text ?? "").trim();
          }
        } catch (err) {
          this.logger.warn?.(
            `[collab] compactMemberContext model turn failed (${chat.id}/${member.label}, mode=${normalizedMode}): ${err.message}`,
          );
        }

        // Guard BEFORE closing sessions or mutating member/timeline: if resetMemberContext or member removal
        // occurred while awaiting the model turn, abort cleanly without touching newer sessions/state or writing timeline.
        if (this._stopping || this._stopped || !this._isChatLive(chat) || isResetOrStale()) {
          const wasReset = isResetOrStale();
          if (compactSession && this._sessions.get(key) === compactSession) {
            this._sessions.delete(key);
            await compactSession.closeAndWait({ immediate: true }).catch(() => {});
          }
          clearCompactingState();
          return {
            ok: false,
            aborted: true,
            ...(wasReset ? { reset: true } : {}),
            mode: normalizedMode,
            memberId: member.id,
            summary: "",
            chat: this._isChatLive(chat) ? this._formatChatForApi(chat) : null,
          };
        }

        if (!summary) {
          // Deterministic extractive fallback when live model summary is unavailable
          usedFallbackSummary = true;
          summary = compactPrompt.replace(/^请执行上下文压缩[^\n]*\n*/, "").trim().slice(0, 1800) || compactPrompt.slice(0, 1800);
        }

        // Close warm process and reset conversationId + cumulativeUsage cleanly
        const activeSession = this._sessions.get(key);
        if (activeSession) {
          this._sessions.delete(key);
          await this._closeOrReleaseSessionAndWait(activeSession, {
            conversationId: member.conversationId,
            reusable: false,
            immediate: true,
          });
        }
        this._dropWarmSessionForMember(member);
        const pAbort = this._providerAborts.get(key);
        if (pAbort) {
          this._providerAborts.delete(key);
          try {
            pAbort.abort("上下文已压缩");
          } catch {}
        }
        this._resetMemberPromptState(key);

        if (this._stopping || this._stopped || !this._isChatLive(chat) || isResetOrStale()) {
          const wasReset = isResetOrStale();
          clearCompactingState();
          return {
            ok: false,
            aborted: true,
            ...(wasReset ? { reset: true } : {}),
            mode: normalizedMode,
            memberId: member.id,
            summary: "",
            chat: this._isChatLive(chat) ? this._formatChatForApi(chat) : null,
          };
        }

        member.conversationId = "";
        member.lastUsage = null;
        member.cumulativeUsage = null;
        member.compactedSummary = summary;
        member.injectedCapabilityPacks = [];
        member.injectedMemoryIds = [];
        this._resetMemberPromptState(key, member);
        member.status = "idle";
        const curRt = this._runtimes.get(key);
        if (curRt) {
          curRt.liveUsage = null;
          curRt.planSteps = [];
          curRt.progress = null;
          if (normalizedMode === "auto") {
            curRt.lastAutoCompactCompletedAt = this._now();
          }
        }

        // Clear compacting flag BEFORE emitting timeline/chat_updated so clients immediately see compacting=false and 0% usage
        clearCompactingState();

        const thresholdPct = this.getAutoCompactConfig().thresholdPct;
        const pctRounded =
          triggerUsage && Number.isFinite(Number(triggerUsage.contextUsagePct))
            ? Math.round(Number(triggerUsage.contextUsagePct))
            : null;
        const cleanReason = String(reason || "").trim();
        const autoReasonText =
          cleanReason || (pctRounded !== null ? `水位 ${pctRounded}% 达到阈值 ${thresholdPct}%` : `水位达到阈值 ${thresholdPct}%`);
        const systemText =
          normalizedMode === "auto"
            ? `已为「${member.label}」执行自动上下文压缩（${autoReasonText}）并重置会话窗口。\n\n${summary}`
            : `已为「${member.label}」执行上下文压缩（/compact）并重置会话窗口。\n\n${summary}`;

        this._appendTimeline(chat, {
          kind: "system",
          sender: {
            memberId: "system",
            role: "system",
            label: normalizedMode === "auto" ? "自动上下文压缩" : "上下文压缩",
            roleTag: "",
          },
          text: systemText,
          meta: {
            eventType: "context_compacted",
            mode: normalizedMode,
            memberId: member.id,
            memberLabel: member.label,
            ...(cleanReason ? { reason: cleanReason } : {}),
            ...(normalizedMode === "auto" ? { thresholdPct } : {}),
            ...(triggerUsage
              ? {
                  triggerUsage: {
                    contextTokens: Number(triggerUsage.contextTokens || 0),
                    contextWindowMax: Number(triggerUsage.contextWindowMax || 0),
                    contextUsagePct: Number(triggerUsage.contextUsagePct || 0),
                  },
                }
              : {}),
            ...(usedFallbackSummary ? { usedFallbackSummary: true } : {}),
          },
        });

        const formattedChat = this._formatChatForApi(chat);
        this._emit("context_compacted", {
          chatId: chat.id,
          memberId: member.id,
          memberLabel: member.label,
          mode: normalizedMode,
          summary,
          usedFallbackSummary,
          ...(triggerUsage ? { triggerUsage } : {}),
          chat: formattedChat,
        });
        this._emitHookEvent("session.context.compacted", {
          chatId: chat.id,
          projectId: chat.projectId || "",
          memberId: member.id,
          memberLabel: member.label,
          role: member.role,
          mode: normalizedMode,
          usedFallbackSummary,
        });

        return {
          ok: true,
          mode: normalizedMode,
          memberId: member.id,
          summary,
          usedFallbackSummary,
          chat: formattedChat,
        };
      } finally {
        const hadPendingLock = !lockCleared && this._activeCompacts.get(key) === compactEntry;
        clearCompactingState();
        if (hadPendingLock && !this._stopping && !this._stopped && this._isChatLive(chat)) {
          this._emitChatUpdated(chat, { persist: false });
        }
        if (
          !_fromDrainLoop &&
          !isResetOrStale() &&
          !this._stopping &&
          !this._stopped &&
          !this._draining.has(key) &&
          (this._queues.get(key) || []).length > 0
        ) {
          void this._drainMemberQueue(chat.id, member.id);
        }
      }
    })().then(resolveCompact, rejectCompact);

    return compactPromise;
  }

  async runAutomationTask(automation = {}) {
    const task = automation && typeof automation === "object" ? automation : {};
    const prompt = String(task.prompt || "").trim();
    if (!prompt) {
      return { ok: false, chatId: "", summary: "", error: "定时任务缺少执行提示词 (prompt)" };
    }

    const rawName = String(task.name || "定时巡检").trim();
    const title = rawName.startsWith("[定时任务]") ? rawName : `[定时任务] ${rawName}`;
    const initialRoles = [];
    if (task.isolateWorktree) {
      initialRoles.push({
        role: "dev",
        isolateWorktree: true,
        model: String(task.model || "").trim(),
        effort: String(task.effort || "").trim(),
        cwd: String(task.cwd || "").trim(),
        ...(task.provider ? { provider: task.provider } : {}),
      });
    }

    let created;
    try {
      created = this.createChat({
        title,
        workspaceId: String(task.workspaceId || "").trim(),
        defaultCwd: String(task.cwd || "").trim(),
        moderatorModel: String(task.model || "").trim(),
        moderatorEffort: String(task.effort || "").trim(),
        moderatorProvider: String(task.provider || "").trim(),
        permissionMode: String(task.permissionMode || "").trim(),
        initialRoles,
        automationMeta: {
          taskId: String(task.id || "").trim(),
          taskName: rawName,
          triggeredAt: Date.now(),
          isolateWorktree: Boolean(task.isolateWorktree),
          sendToExternalSessionId: resolveAutomationNotifySessionId(task),
        },
      });
    } catch (err) {
      return { ok: false, chatId: "", summary: "", error: err?.message || "创建定时任务对话失败" };
    }

    const chatId = created.id;
    const targetRole = String(task.targetRole || "").trim();
    const promptToSend = targetRole === "dev" && task.isolateWorktree ? `@研发 ${prompt}` : prompt;

    try {
      await this.sendOwnerMessage(chatId, promptToSend);

      // Wait for any follow-up handoffs triggered during the automation run to finish cleanly
      const waitBudgetMs = Math.max(5_000, Number(task.waitTimeoutMs || 15 * 60 * 1000));
      const deadline = Date.now() + waitBudgetMs;
      while (!this._stopping && !this._stopped && Date.now() < deadline) {
        const rawChat = this._getRawChat(chatId);
        if (!rawChat) break;
        const stillBusy = (rawChat.members || []).some((m) => {
          if (m.engine !== "agy") return false;
          const k = this._runtimeKey(chatId, m.id);
          return Boolean(
            this._runtimes.get(k)?.busy ||
              this._runtimes.get(k)?.inTurn ||
              (this._queues.get(k)?.length || 0) > 0,
          );
        });
        if (!stillBusy) break;
        await new Promise((r) => setTimeout(r, 40));
      }

      const rawChat = this._getRawChat(chatId);
      const timeline = Array.isArray(rawChat?.timeline) ? rawChat.timeline : [];
      const memberMsgs = timeline.filter((m) => m && m.kind === "member" && String(m.text || "").trim());
      const lastMemberMsg = memberMsgs[memberMsgs.length - 1] || null;
      const lastErrMsg = timeline.findLast(
        (m) =>
          m?.kind === "system" &&
          (m.meta?.eventType === "turn_verification_failed" || (!lastMemberMsg && m.level === "error")),
      );

      if (lastErrMsg) {
        return {
          ok: false,
          chatId,
          summary: lastMemberMsg?.text || "",
          error: String(lastErrMsg.meta?.issues?.join("；") || lastErrMsg.text || "定时任务执行异常").trim(),
        };
      }

      const summary = String(lastMemberMsg?.text || "定时任务已完成").trim();
      const targetExternalSession = resolveAutomationNotifySessionId(task);
      if (targetExternalSession) {
        const plainText = stripMarkdownForPlainText(`[定时任务] ${rawName}\n${summary}`);
        try {
          if (typeof this.deps.externalSender === "function") {
            await this.deps.externalSender(targetExternalSession, plainText, {
              chatId,
              automation: task,
            });
          } else if (this.deps.bridge?.sendDirectMessage) {
            await this.sendResultToExternalSession(chatId, {
              sessionId: targetExternalSession,
              text: plainText,
              authorLabel: "定时任务",
            });
          }
        } catch (extErr) {
          this.logger.warn?.(`[collab] automation external notification failed (${chatId}): ${extErr.message}`);
        }
      }

      return { ok: true, chatId, summary, error: "" };
    } catch (err) {
      return {
        ok: false,
        chatId,
        summary: "",
        error: err?.message || String(err),
      };
    }
  }

  // MARK: - Shutdown

  async stop() {
    if (this._stopping || this._stopped) {
      this._stopped = true;
      return;
    }
    this._stopping = true;
    if (this._recoveryTimer) {
      clearTimeout(this._recoveryTimer);
      this._recoveryTimer = null;
    }
    if (this._zombieTimer) {
      clearInterval(this._zombieTimer);
      this._zombieTimer = null;
    }
    if (this._offGateway) {
      this._offGateway();
      this._offGateway = null;
    }

    const now = Date.now();
    const stopReason = "应用关闭或重启导致任务中断";
    for (const chat of this.state.chats || []) {
      if (!chat || chat.status === "archived") continue;
      this._captureShutdownCheckpointForChat(chat, { now, reason: stopReason });
    }
    // Synchronously flush any pending coalesced async chat/index writes before exit
    try {
      this.chatStore.flushSync();
    } catch (err) {
      this.logger.warn?.(`[collab] flushSync on stop failed: ${err.message}`);
    }
    try {
      this.deps.memoryStore?.flush?.();
    } catch (err) {
      this.logger.warn?.(`[collab] memoryStore flush on stop failed: ${err.message}`);
    }

    this._stopped = true;

    for (const q of this._queues.values()) {
      if (Array.isArray(q) && q.length > 0) {
        const dropped = q.splice(0, q.length);
        for (const j of dropped) {
          try {
            j.resolve?.({ interruptedForRestart: true });
          } catch {}
        }
      }
    }
    this._queues.clear();

    const closes = [];
    for (const s of this._sessions.values()) {
      closes.push(this._closeOrReleaseSessionAndWait(s, { reusable: false, immediate: true }));
    }
    this._sessions.clear();
    for (const ctrl of this._providerAborts.values()) {
      try {
        ctrl.abort("服务关闭");
      } catch {}
    }
    this._providerAborts.clear();
    try {
      this.permissionGuard?.dispose?.();
    } catch {}
    if (this._ownsCheckpointScheduler && this.asyncCheckpointScheduler?.dispose) {
      try {
        this.asyncCheckpointScheduler.dispose();
      } catch {}
    }
    if (this._ownsSessionPool && this.sessionPoolManager?.shutdown) {
      closes.push(this.sessionPoolManager.shutdown({ immediate: true }).catch(() => {}));
    }
    if (this.deps.resourceManager?.stopAll) {
      closes.push(this.deps.resourceManager.stopAll().catch(() => {}));
    }
    await Promise.allSettled(closes);
  }

  flushAgyConversationCleanups() { return this._agyCleaner.flush(); }
  async dispose() {
    return this.stop();
  }
}
