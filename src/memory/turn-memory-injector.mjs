import { DEFAULT_MEMORY_CONFIG, normalizeMemoryConfig } from "./memory-config.mjs";
import { findDuplicateMemoryEntry, mergeMemoryDraftIntoExisting } from "./memory-dedupe.mjs";
import { isLowInfoIncrementalQuery } from "./memory-ranking.mjs";
import { buildRetrievalQueryFromChat, resolveChatRepoKey, retrieveMemories } from "../memory-retriever.mjs";

export const MAX_INJECTED_MEMORIES_LOG = 48;

export function normalizeInjectedMemoryIds(raw) {
  if (!raw) return [];
  const iterable = raw instanceof Set ? raw : Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const item of iterable) {
    const clean = String(item ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Initialize a member's injectedMemoryIds from persisted member state,
 * or backfill legacy chats from chat.injectedMemories rows matching member.label.
 */
export function seedMemberInjectedMemoryIds(member, chat = null) {
  if (member && Array.isArray(member.injectedMemoryIds)) {
    return normalizeInjectedMemoryIds(member.injectedMemoryIds);
  }
  const label = String(member?.label || "").trim();
  const records = Array.isArray(chat?.injectedMemories) ? chat.injectedMemories : [];
  if (!label || records.length === 0) return [];
  return normalizeInjectedMemoryIds(
    records.filter((m) => m && m.id && String(m.memberLabel || "").trim() === label).map((m) => m.id),
  );
}

export function appendInjectedMemoryLog(
  chat,
  member,
  selectedMemories = [],
  { recallMode = "initial", maxEntries = MAX_INJECTED_MEMORIES_LOG, nowMs = Date.now() } = {},
) {
  if (!chat || !Array.isArray(selectedMemories) || selectedMemories.length === 0) {
    return { addedAny: false, entries: Array.isArray(chat?.injectedMemories) ? chat.injectedMemories : [] };
  }
  chat.injectedMemories = Array.isArray(chat.injectedMemories) ? chat.injectedMemories : [];
  const existingMap = new Map(chat.injectedMemories.map((m) => [m.id, m]));
  let addedAny = false;
  for (const mem of selectedMemories) {
    if (!mem?.id || existingMap.has(mem.id)) continue;
    chat.injectedMemories.push({
      id: mem.id, kind: mem.kind, scope: mem.scope, repoKey: mem.repoKey || "",
      title: mem.title, summary: mem.summary, memberLabel: member?.label || "",
      recallMode, injectedAt: nowMs,
    });
    existingMap.set(mem.id, true);
    addedAny = true;
  }
  if (chat.injectedMemories.length > maxEntries) chat.injectedMemories = chat.injectedMemories.slice(-maxEntries);
  return { addedAny, entries: chat.injectedMemories };
}

function emptyRecallResult(mode, queryChars, skippedReason) {
  return {
    retrieved: null,
    promptText: "",
    newlyInjectedIds: [],
    addedLogEntries: false,
    diagnostics: { mode, queryChars, candidateCount: 0, selectedCount: 0, workflowIndexCount: 0, deduped: 0, scores: [], skippedReason },
  };
}

/**
 * Execute initial cold-start recall or per-turn incremental topic-shift recall.
 * Records ONLY full rendered cards (`injectedIds`), never single-line `workflowIndex` entries.
 */
export function runTurnMemoryRecall({
  memoryStore,
  memoryConfig = {},
  rawConfig = {},
  chat,
  member,
  effectiveTriggerText = "",
  wasPrimedBeforeTurn = false,
  isVerificationRetry = false,
  isResumeFallback = false,
  skipIncrementalRecall = false,
  memberInjectedIds = null,
  logger = null,
} = {}) {
  const mode = wasPrimedBeforeTurn ? "incremental" : "initial";
  const triggerStr = String(effectiveTriggerText || "");
  const queryChars = triggerStr.trim().length;
  if (!memoryStore || memoryConfig?.enabled === false) return emptyRecallResult(mode, queryChars, "disabled");

  const cfg = normalizeMemoryConfig(memoryConfig || {});
  const repoKey = resolveChatRepoKey(chat, { member, repoMap: rawConfig?.mrReview?.repoMap || {} });

  if (!wasPrimedBeforeTurn) {
    const retrieved = retrieveMemories(memoryStore, {
      query: buildRetrievalQueryFromChat(chat, triggerStr),
      repoKey,
      role: member?.role || "",
      maxItems: cfg.maxInjectedMemories ?? DEFAULT_MEMORY_CONFIG.maxInjectedMemories,
      maxWorkflowIndex: cfg.maxInjectedWorkflowIndex ?? DEFAULT_MEMORY_CONFIG.maxInjectedWorkflowIndex,
      maxChars: cfg.maxInjectedChars ?? DEFAULT_MEMORY_CONFIG.maxInjectedChars,
      minRelevanceScore: cfg.minRelevanceScore ?? DEFAULT_MEMORY_CONFIG.minRelevanceScore,
      includeGlobalCatalog: true,
      mode: "collab",
    });
    let addedLogEntries = false;
    if (retrieved.injectedIds.length > 0) {
      memoryStore.recordHits(retrieved.injectedIds);
      addedLogEntries = appendInjectedMemoryLog(chat, member, retrieved.selected, { recallMode: "initial" }).addedAny;
    }
    if (retrieved.selected.length > 0 || retrieved.workflowIndex.length > 0) {
      logger?.info?.(
        `[collab] memory recall (${member?.label || member?.role || "member"}, initial): selected=${retrieved.selected.length} wfIndex=${retrieved.workflowIndex.length} deduped=${retrieved.diagnostics?.deduped || 0}`,
      );
    }
    return { retrieved, promptText: retrieved.promptText, newlyInjectedIds: retrieved.injectedIds, addedLogEntries, diagnostics: retrieved.diagnostics };
  }

  let skipReason = "";
  if (cfg.enableIncrementalRecall === false) skipReason = "incremental_disabled";
  else if (skipIncrementalRecall) skipReason = "continuation_turn";
  else if (isVerificationRetry) skipReason = "verification_retry";
  else if (isResumeFallback) skipReason = "resume_fallback";
  else if (isLowInfoIncrementalQuery(triggerStr)) skipReason = "low_info_query";
  if (skipReason) return emptyRecallResult("incremental", queryChars, skipReason);

  const excludeIds = memberInjectedIds instanceof Set ? memberInjectedIds : new Set(normalizeInjectedMemoryIds(memberInjectedIds));
  const retrieved = retrieveMemories(memoryStore, {
    query: triggerStr,
    repoKey,
    role: member?.role || "",
    maxItems: cfg.incrementalMaxMemories ?? DEFAULT_MEMORY_CONFIG.incrementalMaxMemories,
    maxWorkflowIndex: 0,
    maxChars: cfg.incrementalMaxChars ?? DEFAULT_MEMORY_CONFIG.incrementalMaxChars,
    minRelevanceScore: cfg.incrementalMinRelevanceScore ?? DEFAULT_MEMORY_CONFIG.incrementalMinRelevanceScore,
    incremental: true,
    excludeIds,
    dedupeAgainstExcluded: true,
    mode: "collab",
  });
  let addedLogEntries = false;
  if (retrieved.promptText && retrieved.injectedIds.length > 0) {
    memoryStore.recordHits(retrieved.injectedIds);
    addedLogEntries = appendInjectedMemoryLog(chat, member, retrieved.selected, { recallMode: "incremental" }).addedAny;
    logger?.info?.(
      `[collab] memory recall (${member?.label || member?.role || "member"}, incremental): selected=${retrieved.selected.length} deduped=${retrieved.diagnostics?.deduped || 0} queryChars=${queryChars}`,
    );
  }
  return { retrieved, promptText: retrieved.promptText, newlyInjectedIds: retrieved.injectedIds, addedLogEntries, diagnostics: retrieved.diagnostics };
}

/**
 * Shared handler for `save_memory` group action with pre-write deduplication & merge.
 */
export function handleSaveMemoryWithDedupe({
  memoryStore,
  action = {},
  chat,
  actor,
  sourceEntry = null,
  memoryConfig = {},
  rawConfig = {},
} = {}) {
  const defaultRepoKey = resolveChatRepoKey(chat, { member: actor, repoMap: rawConfig?.mrReview?.repoMap || {} });
  const desiredScope = String(action.scope || (defaultRepoKey && action.kind !== "preference" ? "repo" : "global")).trim();
  const repoKey = desiredScope === "repo" ? action.repoKey || defaultRepoKey : "";
  const memStatus = memoryConfig?.activationMode === "review_all" ? "pending" : "active";
  const evidence = {
    chatId: chat?.id || "", chatTitle: chat?.title || "",
    messageIds: sourceEntry?.id ? [sourceEntry.id] : [],
    capturedAt: Date.now(), reason: `由「${actor?.label || "成员"}」在对话中主动保存`,
  };
  const targetId = String(action.targetId || "").trim();
  if (targetId && memoryStore.getMemory(targetId)) {
    const res = memoryStore.updateMemory(
      targetId,
      { kind: action.kind, scope: desiredScope, repoKey, roles: action.roles, title: action.title, summary: action.summary, trigger: action.trigger, content: action.content, antiPatterns: action.antiPatterns, tags: action.tags, confidence: action.confidence ?? 0.92 },
      { appendEvidence: evidence, bumpVersion: true },
    );
    return { mode: "updated", memory: res.memory, redactedCount: res.redactedCount, matchedId: targetId };
  }
  const candidate = {
    kind: action.kind || "workflow", scope: desiredScope, repoKey, roles: action.roles || ["all"],
    title: action.title, summary: action.summary, trigger: action.trigger, content: action.content,
    antiPatterns: action.antiPatterns || [], tags: action.tags || [], confidence: action.confidence ?? 0.92, status: memStatus,
  };
  if (!action.forceCreate) {
    const dupCheck = findDuplicateMemoryEntry(candidate, memoryStore.getIndexEntries());
    if (dupCheck.duplicate && dupCheck.matchedId) {
      const existing = memoryStore.getMemory(dupCheck.matchedId);
      if (existing) {
        const res = memoryStore.updateMemory(existing.id, mergeMemoryDraftIntoExisting(existing, candidate), {
          appendEvidence: { ...evidence, reason: `自动去重合并（${dupCheck.reason}）：${evidence.reason}` },
          bumpVersion: true, preserveTagsIfEmpty: true,
        });
        return { mode: "merged", memory: res.memory, redactedCount: res.redactedCount, matchedId: existing.id, matchReason: dupCheck.reason };
      }
    }
  }
  const res = memoryStore.createMemory(candidate, { sourceType: "agent_explicit", evidence });
  return { mode: "created", memory: res.memory, redactedCount: res.redactedCount, matchedId: "" };
}
