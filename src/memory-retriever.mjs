import { normalizeRepoKey } from "./memory-store.mjs";
import {
  MEMORY_STOPWORDS,
  computeTokenSetMetrics,
  extractFilteredTokenSet,
  extractHybridTokens,
} from "./memory/memory-dedupe.mjs";
import {
  KIND_LABELS,
  buildFormattedMemoryResult,
  buildWorkflowCatalog,
  computeRecencyMultiplier,
  formatIncrementalMemoriesForPrompt,
  formatMemoriesForPrompt,
  formatSingleMemoryCard,
  isGuaranteedGlobalPreference,
  isLowInfoIncrementalQuery,
  passesIncrementalPrecisionGate,
  selectRankedMemories,
} from "./memory/memory-ranking.mjs";

export {
  MEMORY_STOPWORDS,
  computeRecencyMultiplier,
  computeTokenSetMetrics,
  extractFilteredTokenSet,
  extractHybridTokens,
  formatIncrementalMemoriesForPrompt,
  formatMemoriesForPrompt,
  isLowInfoIncrementalQuery,
};

const DEFAULT_MIN_RELEVANCE_SCORE = 0.55;
const FLAG_PENALTY_FACTOR = 0.4;
const _entryTokensWeak = new WeakMap();
const _entryTokensBySig = new Map();
const MAX_TOKEN_SIG_CACHE = 2048;
const _storeIndexCache = new WeakMap();

function packHybridTokens(toks) {
  if (!toks || (toks.words.size === 0 && toks.bigrams.size === 0)) return null;
  return { words: toks.words, wordsArr: [...toks.words], bigrams: toks.bigrams, bigramsArr: [...toks.bigrams] };
}

function getCachedEntryTokens(entry) {
  if (!entry || typeof entry !== "object") return { trigger: null, tags: null, title: null, summary: null };
  const trigger = entry.trigger || "";
  const title = entry.title || "";
  const summary = entry.summary || "";
  const tagsRef = entry.tags;
  const tagsLen = Array.isArray(tagsRef) ? tagsRef.length : 0;
  const tagsStr = tagsLen === 0 ? "" : tagsLen === 1 ? String(tagsRef[0] ?? "") : tagsRef.join(" ");
  const weakHit = _entryTokensWeak.get(entry);
  if (weakHit && weakHit.updatedAt === entry.updatedAt && weakHit.trigger === trigger && weakHit.title === title && weakHit.summary === summary && weakHit.tagsStr === tagsStr) {
    return weakHit.tokens;
  }
  const sig = `${entry.id || ""}|${entry.updatedAt || 0}|${trigger.length}|${title.length}|${summary.length}|${tagsLen}`;
  const sigHit = _entryTokensBySig.get(sig);
  if (sigHit && sigHit.trigger === trigger && sigHit.title === title && sigHit.summary === summary && sigHit.tagsStr === tagsStr) {
    _entryTokensWeak.set(entry, { updatedAt: entry.updatedAt, trigger, title, summary, tagsStr, tokens: sigHit.tokens });
    return sigHit.tokens;
  }
  const tokens = {
    trigger: trigger ? packHybridTokens(extractHybridTokens(trigger)) : null,
    tags: tagsStr ? packHybridTokens(extractHybridTokens(tagsStr)) : null,
    title: title ? packHybridTokens(extractHybridTokens(title)) : null,
    summary: summary ? packHybridTokens(extractHybridTokens(summary)) : null,
  };
  _entryTokensWeak.set(entry, { updatedAt: entry.updatedAt, trigger, title, summary, tagsStr, tokens });
  if (_entryTokensBySig.size >= MAX_TOKEN_SIG_CACHE) {
    const oldest = _entryTokensBySig.keys().next().value;
    if (oldest !== undefined) _entryTokensBySig.delete(oldest);
  }
  _entryTokensBySig.set(sig, { trigger, title, summary, tagsStr, tokens });
  return tokens;
}

function computeOverlapScoreFromTokens(queryTokens, target) {
  if (!target) return 0;
  const qwSize = queryTokens.words.size;
  const qbgSize = queryTokens.bigrams.size;
  if (qwSize === 0 && qbgSize === 0) return 0;
  let score = 0;
  const twSize = target.words.size;
  if (qwSize > 0 && twSize > 0) {
    let wordHits = 0;
    const [smallArr, largeSet] = qwSize <= twSize
      ? [queryTokens.wordsArr || [...queryTokens.words], target.words]
      : [target.wordsArr || [...target.words], queryTokens.words];
    for (let i = 0; i < smallArr.length; i++) if (largeSet.has(smallArr[i])) wordHits++;
    if (wordHits > 0) score += (wordHits / Math.min(qwSize, 8)) * 1.4 + Math.min(0.6, wordHits * 0.15);
  }
  const tbgSize = target.bigrams.size;
  if (qbgSize > 0 && tbgSize > 0) {
    let bgHits = 0;
    const [smallArr, largeSet] = qbgSize <= tbgSize
      ? [queryTokens.bigramsArr || [...queryTokens.bigrams], target.bigrams]
      : [target.bigramsArr || [...target.bigrams], queryTokens.bigrams];
    for (let i = 0; i < smallArr.length; i++) if (largeSet.has(smallArr[i])) bgHits++;
    if (bgHits > 0) score += (bgHits / (Math.sqrt(qbgSize * tbgSize) || 1)) * 1.6;
  }
  return score;
}

function getOrBuildStoreTokenIndex(memoryStore, allEntries) {
  const rev = Number.isInteger(memoryStore?._revision) ? memoryStore._revision : -1;
  const cached = _storeIndexCache.get(memoryStore);
  if (cached && rev >= 0 && cached.rev === rev && cached.len === allEntries.length) return cached;
  const wordPostings = new Map();
  const bigramPostings = new Map();
  const addPostings = (toks, entryId) => {
    if (!toks) return;
    for (const w of toks.words) {
      let set = wordPostings.get(w);
      if (!set) wordPostings.set(w, (set = new Set()));
      set.add(entryId);
    }
    for (const bg of toks.bigrams) {
      let set = bigramPostings.get(bg);
      if (!set) bigramPostings.set(bg, (set = new Set()));
      set.add(entryId);
    }
  };
  for (const entry of allEntries) {
    if (!entry?.id) continue;
    const toks = getCachedEntryTokens(entry);
    addPostings(toks.trigger, entry.id);
    addPostings(toks.tags, entry.id);
    addPostings(toks.title, entry.id);
    addPostings(toks.summary, entry.id);
  }
  const built = { rev, len: allEntries.length, wordPostings, bigramPostings };
  if (memoryStore && typeof memoryStore === "object" && rev >= 0) _storeIndexCache.set(memoryStore, built);
  return built;
}

/**
 * Resolve the normalized `repoKey` for a collaboration chat / member context.
 */
export function resolveChatRepoKey(chat, { member = null, repoMap = {} } = {}) {
  const candidates = [];

  if (member) {
    if (member.mr?.repoName) candidates.push(member.mr.repoName);
    if (member.peerMr?.repoName) candidates.push(member.peerMr.repoName);
    if (member.worktree?.repoPath) candidates.push(member.worktree.repoPath);
    if (member.worktree?.worktreePath) candidates.push(member.worktree.worktreePath);
    if (member.cwd) candidates.push(member.cwd);
  }

  if (chat) {
    if (chat.worktree?.repoPath) candidates.push(chat.worktree.repoPath);
    if (chat.worktree?.worktreePath) candidates.push(chat.worktree.worktreePath);
    if (chat.defaultCwd) candidates.push(chat.defaultCwd);
    for (const m of chat.members || []) {
      if (m?.mr?.repoName) candidates.push(m.mr.repoName);
      if (m?.peerMr?.repoName) candidates.push(m.peerMr.repoName);
    }
  }

  for (const raw of candidates) {
    const key = normalizeRepoKey(raw, repoMap);
    if (key) return key;
  }
  return "";
}

/**
 * Build a concise retrieval query from a collaboration chat's title, first owner message,
 * and current trigger prompt.
 */
export function buildRetrievalQueryFromChat(chat, triggerPrompt = "") {
  const parts = [];
  if (chat?.title) parts.push(String(chat.title).trim());
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  const firstOwner = timeline.find((m) => m && (m.kind === "owner" || m.sender?.role === "owner") && m.text);
  if (firstOwner?.text) parts.push(String(firstOwner.text).slice(0, 400));
  if (triggerPrompt) parts.push(String(triggerPrompt).slice(0, 600));
  return parts.filter(Boolean).join("\n");
}

function computeLexicalBreakdown(entry, queryTokens) {
  if (!entry) return { trigger: 0, tag: 0, title: 0, summary: 0, total: 0 };
  const resolved =
    typeof queryTokens === "string"
      ? packHybridTokens(extractHybridTokens(queryTokens))
      : queryTokens;
  if (!resolved || (resolved.words.size === 0 && resolved.bigrams.size === 0)) {
    return { trigger: 0, tag: 0, title: 0, summary: 0, total: 0 };
  }
  const cachedTokens = getCachedEntryTokens(entry);
  const trigger = Math.round(computeOverlapScoreFromTokens(resolved, cachedTokens.trigger) * 2.5 * 10000) / 10000;
  const tag = Math.round(computeOverlapScoreFromTokens(resolved, cachedTokens.tags) * 2.2 * 10000) / 10000;
  const title = Math.round(computeOverlapScoreFromTokens(resolved, cachedTokens.title) * 2.0 * 10000) / 10000;
  const summary = Math.round(computeOverlapScoreFromTokens(resolved, cachedTokens.summary) * 1.3 * 10000) / 10000;
  return { trigger, tag, title, summary, total: Math.round((trigger + tag + title + summary) * 10000) / 10000 };
}

export function computeLexicalRelevance(entry, queryTokens) {
  return computeLexicalBreakdown(entry, queryTokens).total;
}

export function scoreMemoryEntry(
  entry,
  { queryTokens, repoKey = "", role = "", nowMs = Date.now(), skipLexical = false, lexicalScore = null } = {},
) {
  let score = 0;

  // 1. Scope fit
  const entryRepo = String(entry.repoKey || "").toLowerCase();
  const targetRepo = String(repoKey || "").toLowerCase();
  if (entry.scope === "repo" && targetRepo && entryRepo === targetRepo) {
    score += 3.0;
  } else if (entry.scope === "global") {
    score += entry.kind === "preference" ? 1.5 : 1.2;
  }

  // 2. Role fit
  const roles = Array.isArray(entry.roles) && entry.roles.length > 0 ? entry.roles : ["all"];
  if (role && roles.includes(role)) {
    score += 0.8;
  } else if (roles.includes("all")) {
    score += 0.25;
  }

  // 3. Lexical + CJK bigram relevance across key fields
  if (!skipLexical) {
    const lex =
      typeof lexicalScore === "number" && Number.isFinite(lexicalScore)
        ? lexicalScore
        : computeLexicalRelevance(entry, queryTokens);
    score += lex;
  }

  // 4. Confidence weighting (hitCount Matthew-effect boost intentionally removed)
  const confidence = Math.max(0, Math.min(1, Number(entry.confidence ?? 0.8)));
  score *= 0.6 + 0.4 * confidence;

  // 5. Pinned boost, flag penalty & kind-differentiated freshness decay
  if (entry.pinned) {
    score += 1.8;
  }
  if (Number(entry.flagCount || 0) > 0) {
    score *= FLAG_PENALTY_FACTOR;
  }
  score *= computeRecencyMultiplier(entry, nowMs);

  return Math.round(score * 10000) / 10000;
}

function makeEmptyResult({ mode, queryChars, candidateCount = 0, skippedReason = "" }) {
  return {
    selected: [],
    workflowIndex: [],
    promptText: "",
    injectedIds: [],
    totalMatched: 0,
    diagnostics: {
      mode,
      queryChars,
      candidateCount,
      selectedCount: 0,
      workflowIndexCount: 0,
      deduped: 0,
      scores: [],
      skippedReason,
    },
  };
}

/**
 * Retrieve the most relevant memories for a chat/role/query with zero external dependencies.
 */
export function retrieveMemories(
  memoryStore,
  {
    query = "",
    repoKey = "",
    role = "",
    kinds = null,
    scopeFilter = "",
    maxItems = 4,
    maxWorkflowIndex = 8,
    maxChars = 2400,
    minRelevanceScore = DEFAULT_MIN_RELEVANCE_SCORE,
    includePending = false,
    includeGlobalCatalog = true,
    incremental = false,
    excludeIds = null,
    excludedEntries = null,
    dedupeAgainstExcluded = true,
    mode = "collab",
    nowMs = Date.now(),
  } = {},
) {
  const effectiveMode = incremental ? "incremental" : mode;
  const trimmedQuery = String(query || "").trim();
  const queryChars = trimmedQuery.length;

  if (!memoryStore) {
    return makeEmptyResult({ mode: effectiveMode, queryChars, skippedReason: "no_store" });
  }
  if (incremental && isLowInfoIncrementalQuery(trimmedQuery)) {
    return makeEmptyResult({ mode: effectiveMode, queryChars, skippedReason: "low_info_query" });
  }

  const normalizedRepo = repoKey ? normalizeRepoKey(repoKey, memoryStore.repoMap) : "";
  const repoLower = normalizedRepo.toLowerCase();
  const roleLower = String(role || "").trim().toLowerCase();
  const allowedKinds =
    Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds.map((k) => String(k).toLowerCase())) : null;
  const scopeOnly = String(scopeFilter || "").trim().toLowerCase();
  const hasRawQuery = queryChars > 0;
  const effectiveMinRelevance = Number.isFinite(Number(minRelevanceScore))
    ? Math.max(0, Number(minRelevanceScore))
    : DEFAULT_MIN_RELEVANCE_SCORE;

  const allEntries = memoryStore.getIndexEntries();

  // 1. Hard filtering
  const candidates = allEntries.filter((entry) => {
    if (!entry) return false;
    if (includePending) {
      if (entry.status !== "active" && entry.status !== "pending") return false;
    } else if (entry.status !== "active") {
      return false;
    }
    if (allowedKinds && !allowedKinds.has(String(entry.kind || "").toLowerCase())) return false;
    if (scopeOnly === "global" && entry.scope !== "global") return false;
    if (scopeOnly === "repo" && entry.scope !== "repo") return false;
    if (entry.scope === "repo") {
      if (!repoLower || String(entry.repoKey || "").toLowerCase() !== repoLower) return false;
    }
    if (roleLower && roleLower !== "all") {
      const roles = Array.isArray(entry.roles) && entry.roles.length > 0 ? entry.roles : ["all"];
      if (!roles.includes("all") && !roles.includes(roleLower)) return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return makeEmptyResult({ mode: effectiveMode, queryChars, skippedReason: "no_candidates" });
  }

  const queryTokens = packHybridTokens(extractHybridTokens(query)) || {
    words: new Set(),
    wordsArr: [],
    bigrams: new Set(),
    bigramsArr: [],
  };
  const hasQueryTokens = queryTokens.words.size > 0 || queryTokens.bigrams.size > 0;

  let lexicalHitIds = null;
  if (hasQueryTokens && allEntries.length >= 16 && Number.isInteger(memoryStore?._revision)) {
    const storeIdx = getOrBuildStoreTokenIndex(memoryStore, allEntries);
    lexicalHitIds = new Set();
    for (const w of queryTokens.words) {
      const posting = storeIdx.wordPostings.get(w);
      if (posting) for (const id of posting) lexicalHitIds.add(id);
    }
    for (const bg of queryTokens.bigrams) {
      const posting = storeIdx.bigramPostings.get(bg);
      if (posting) for (const id of posting) lexicalHitIds.add(id);
    }
  }

  // 2. Score all candidates (preserving field-level lexical breakdown for incremental precision gating)
  const scored = candidates.map((entry) => {
    const skipLexical = !hasQueryTokens || (lexicalHitIds !== null && !lexicalHitIds.has(entry.id));
    const lexicalBreakdown = skipLexical ? { trigger: 0, tag: 0, title: 0, summary: 0, total: 0 } : computeLexicalBreakdown(entry, queryTokens);
    const lexicalScore = lexicalBreakdown.total;
    const score = scoreMemoryEntry(entry, {
      queryTokens,
      repoKey: normalizedRepo,
      role: roleLower,
      nowMs,
      skipLexical,
      lexicalScore,
    });
    const isSameRepo =
      entry.scope === "repo" && Boolean(repoLower) && String(entry.repoKey || "").toLowerCase() === repoLower;
    return { entry, score, lexicalScore, lexicalBreakdown, isSameRepo };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(Boolean(b.entry.pinned)) - Number(Boolean(a.entry.pinned)) ||
      (Number(b.entry.updatedAt) || 0) - (Number(a.entry.updatedAt) || 0),
  );

  const excludeSet = excludeIds instanceof Set ? excludeIds : new Set(Array.isArray(excludeIds) ? excludeIds : []);
  const resolvedExcludedEntries =
    Array.isArray(excludedEntries) && excludedEntries.length > 0
      ? excludedEntries
      : incremental && dedupeAgainstExcluded !== false && excludeSet.size > 0
        ? allEntries.filter((e) => e && excludeSet.has(e.id))
        : [];

  // 3. Two-tier selection with cluster deduplication
  const applyLexicalGate = hasRawQuery && effectiveMinRelevance > 0;
  const selection = selectRankedMemories({
    scored,
    maxItems,
    effectiveMinRelevance,
    applyLexicalGate,
    hasQueryTokens,
    incremental,
    excludeIds: excludeSet,
    excludedEntries: resolvedExcludedEntries,
    dedupeAgainstExcluded,
  });

  const hydratedSelected = selection.orderedSelected
    .map(({ entry, score, lexicalScore }) => {
      const full = memoryStore.getMemory(entry.id) || entry;
      return { ...full, _score: score, _lexicalScore: lexicalScore };
    })
    .filter(Boolean);

  // 4. Progressive disclosure catalog (never on incremental or autoreply turns)
  let catalog = incremental
    ? { workflowIndex: [], dedupedCount: 0 }
    : buildWorkflowCatalog({
        scored,
        selectedEntries: selection.orderedSelected.map((x) => x.entry),
        selectedIds: selection.selectedIds,
        maxWorkflowIndex,
        applyLexicalGate,
        effectiveMinRelevance,
        includeGlobalCatalog,
        mode,
      });

  let formatted = buildFormattedMemoryResult({
    selected: hydratedSelected,
    workflowIndex: catalog.workflowIndex,
    maxChars,
    mode,
    incremental,
  });

  // If tight maxChars dropped any selected card, release it from catalog exclusion so it can appear as a catalog line.
  if (!incremental && mode !== "autoreply" && maxWorkflowIndex > 0 && formatted.includedIds.length < hydratedSelected.length) {
    const renderedIds = new Set(formatted.includedIds);
    const renderedEntries = selection.orderedSelected
      .filter((x) => renderedIds.has(x.entry.id))
      .map((x) => x.entry);
    catalog = buildWorkflowCatalog({
      scored,
      selectedEntries: renderedEntries,
      selectedIds: renderedIds,
      maxWorkflowIndex,
      applyLexicalGate,
      effectiveMinRelevance,
      includeGlobalCatalog,
      mode,
    });
    formatted = buildFormattedMemoryResult({
      selected: hydratedSelected.filter((m) => renderedIds.has(m.id)),
      workflowIndex: catalog.workflowIndex,
      maxChars,
      mode,
      incremental,
    });
  }

  const includedSet = new Set(formatted.includedIds);
  const includedWfSet = new Set(formatted.includedWorkflowIds || []);
  const finalSelected = hydratedSelected.filter((m) => includedSet.has(m.id));
  const finalWorkflowIndex = catalog.workflowIndex.filter((w) => includedWfSet.has(w.id));
  const totalDeduped = selection.dedupedCount + catalog.dedupedCount;

  const totalMatched = incremental
    ? scored.filter(
        (s) =>
          !excludeSet.has(s.entry.id) &&
          passesIncrementalPrecisionGate(s, effectiveMinRelevance > 0 ? effectiveMinRelevance : 0.0001),
      ).length
    : applyLexicalGate
      ? scored.filter(
          (s) =>
            !excludeSet.has(s.entry.id) &&
            (s.entry.pinned || isGuaranteedGlobalPreference(s.entry) || s.lexicalScore >= effectiveMinRelevance),
        ).length
      : candidates.filter((c) => !excludeSet.has(c.id)).length;

  return {
    selected: finalSelected,
    workflowIndex: finalWorkflowIndex,
    promptText: formatted.promptText,
    injectedIds: formatted.includedIds,
    totalMatched,
    diagnostics: {
      mode: effectiveMode,
      queryChars,
      candidateCount: candidates.length,
      selectedCount: finalSelected.length,
      workflowIndexCount: finalWorkflowIndex.length,
      deduped: totalDeduped,
      scores: finalSelected.map((m) => ({ id: m.id, score: m._score, lexical: m._lexicalScore })),
      skippedReason: selection.skippedReason || "",
    },
  };
}

/**
 * Format results of `search_memory` / `read_memory` group-actions for continuation turns.
 */
export function formatMemoryLookupResultForPrompt({ mode = "search", query = "", results = [], memory = null } = {}) {
  if (mode === "read") {
    if (!memory) {
      return `=== 长期记忆读取结果 ===\n未找到对应的长期记忆条目（可能已被删除）。请直接基于当前上下文继续推进。`;
    }
    const kindLabel = KIND_LABELS[memory.kind] || memory.kind;
    const scopeLabel = memory.scope === "repo" && memory.repoKey ? `仓库:${memory.repoKey}` : "全局";
    const lines = [
      "=== 长期记忆完整内容 ===",
      `ID: ${memory.id}`,
      `标题: ${memory.title}`,
      `类型: ${kindLabel} | 作用域: ${scopeLabel} | 状态: ${memory.status} | 置信度: ${Number(memory.confidence || 0).toFixed(2)}`,
    ];
    if (memory.trigger) lines.push(`适用场景: ${memory.trigger}`);
    if (memory.tags?.length) lines.push(`标签: ${memory.tags.join("、")}`);
    lines.push("", "【详细步骤 / 内容】", String(memory.content || memory.summary || "").trim());
    if (Array.isArray(memory.antiPatterns) && memory.antiPatterns.length > 0) {
      lines.push("", "【避坑禁区】", ...memory.antiPatterns.map((a) => `- ${a}`));
    }
    lines.push("", "请结合上述长期记忆继续完成当前任务。");
    return lines.join("\n");
  }

  if (!Array.isArray(results) || results.length === 0) {
    return `=== 长期记忆检索结果（关键词：${query || "全部"}） ===\n未命中相关长期记忆条目。请直接基于当前仓库与对话上下文推进。`;
  }

  const lines = [
    `=== 长期记忆检索结果（关键词：${query || "全部"}，命中 ${results.length} 条） ===`,
    ...results.map((m) => formatSingleMemoryCard(m, 420)),
    "",
    "如需某条记忆的完整详细步骤，可在 group-actions 中使用 read_memory；否则请直接基于上述结果继续回答或执行。",
  ];
  return lines.join("\n");
}
