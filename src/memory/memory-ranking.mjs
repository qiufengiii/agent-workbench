import { dedupeScoredMemories } from "./memory-dedupe.mjs";

export const KIND_LABELS = Object.freeze({
  workflow: "工作流",
  pitfall: "避坑经验",
  preference: "偏好口径",
  repo_knowledge: "仓库约定",
});

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_PINNED_GUARANTEE = 2;
const EVERGREEN_KINDS = new Set(["workflow", "preference"]);
const LOW_INFO_ACK_TOKENS = new Set([
  "收到", "好的", "好", "行", "可以", "ok", "okay", "okk", "yes", "yep", "yeah", "no", "nope",
  "谢谢", "多谢", "感谢", "确认", "明白", "了解", "知道了", "没问题", "继续", "继续吧",
  "好的呢", "收到啦", "同意", "嗯", "嗯嗯", "哦", "哦哦", "赞", "棒", "哈哈", "辛苦了",
  "麻烦了", "done", "thx", "thanks", "gotit", "sure", "ack", "roger", "noted", "lgtm", "+1", "1", "k",
]);

/**
 * Kind-differentiated freshness decay:
 * - pinned: always 1.0
 * - evergreen (workflow / preference): 180d grace, 365d half-life, floor 0.90 (0.94 if conf >= 0.90 & unflagged)
 * - code-coupled (pitfall / repo_knowledge): 90d grace, 180d half-life, floor 0.72
 */
export function computeRecencyMultiplier(entry, nowMs = Date.now()) {
  if (!entry || entry.pinned) return 1.0;
  const refTs = Math.max(Number(entry.lastHitAt || 0), Number(entry.updatedAt || 0), Number(entry.createdAt || 0));
  if (!refTs || refTs >= nowMs) return 1.0;
  const ageDays = (nowMs - refTs) / MS_PER_DAY;
  const isEvergreen = EVERGREEN_KINDS.has(String(entry.kind || "").toLowerCase());
  const graceDays = isEvergreen ? 180 : 90;
  if (ageDays <= graceDays) return 1.0;
  const halfLifeDays = isEvergreen ? 365 : 180;
  const highConfUnflagged = Number(entry.confidence ?? 0) >= 0.90 && !(Number(entry.flagCount || 0) > 0);
  const floor = isEvergreen ? (highConfUnflagged ? 0.94 : 0.90) : 0.72;
  return Math.max(floor, Math.pow(0.5, (ageDays - graceDays) / halfLifeDays));
}

/**
 * Suppress low-information acknowledgements on incremental turns without filtering
 * real short commands such as "发布", "上线", "合入", or "新建对话".
 */
export function isLowInfoIncrementalQuery(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return true;
  const stripped = trimmed
    .replace(/[。.!！~～?？,，、;；:：'"“”‘’()（）[\]【】\s👌👍🙏✅❤️🎉]+/g, " ")
    .trim()
    .toLowerCase();
  if (!stripped || stripped.length === 1) return true;
  if (trimmed.length > 24) return false;
  if (LOW_INFO_ACK_TOKENS.has(stripped.replace(/\s+/g, ""))) return true;
  const parts = stripped.split(/\s+/).filter(Boolean);
  return parts.length > 0 && parts.every((p) => LOW_INFO_ACK_TOKENS.has(p));
}

export function isGuaranteedGlobalPreference(entry) {
  return (
    entry?.scope === "global" &&
    entry?.kind === "preference" &&
    Number(entry?.confidence ?? 0) >= 0.9 &&
    !(Number(entry?.flagCount || 0) > 0)
  );
}

export function passesIncrementalPrecisionGate(s, minLex = 0.65) {
  if (!s || s.lexicalScore < minLex) return false;
  const bd = s.lexicalBreakdown;
  if (!bd) return s.lexicalScore >= Math.max(minLex, 2.0);
  if (bd.trigger >= 0.70 || bd.tag >= 0.70) return true;
  if (bd.title >= 1.80) return true;
  return s.lexicalScore >= Math.max(minLex * 2.5, 2.2);
}

/**
 * Two-tier selection with cluster deduplication:
 * - Initial turn: excludeIds filtered -> pinned guarantee (<=2) -> lexical hits -> zero-lexical global prefs backfill
 * - Incremental turn: strictly excludes excludeIds & skips pinned/zero-lexical fallback, deduping against excludedEntries
 */
export function selectRankedMemories({
  scored = [],
  maxItems = 4,
  effectiveMinRelevance = 0.55,
  applyLexicalGate = true,
  hasQueryTokens = true,
  incremental = false,
  excludeIds = null,
  excludedEntries = [],
  dedupeAgainstExcluded = true,
} = {}) {
  const excludeSet = excludeIds instanceof Set ? excludeIds : new Set(Array.isArray(excludeIds) ? excludeIds : []);
  const eligible = excludeSet.size > 0 ? scored.filter((s) => !excludeSet.has(s.entry.id)) : scored;
  const seedPool = incremental && dedupeAgainstExcluded !== false ? [...excludedEntries] : [];
  const selectedIds = new Set();
  const ordered = [];
  let dedupedCount = 0;

  const tryPickBatch = (candidates, limit) => {
    if (candidates.length === 0 || ordered.length >= limit) return;
    const { kept, deduped } = dedupeScoredMemories(candidates, {
      existingEntries: [...seedPool, ...ordered.map((x) => x.entry)],
    });
    dedupedCount += deduped.length;
    for (const item of kept) {
      if (ordered.length >= limit) break;
      if (selectedIds.has(item.entry.id)) continue;
      selectedIds.add(item.entry.id);
      ordered.push(item);
    }
  };

  if (incremental) {
    if (!hasQueryTokens) {
      return { orderedSelected: [], selectedIds, dedupedCount: 0, skippedReason: "no_query_tokens" };
    }
    const minLex = effectiveMinRelevance > 0 ? effectiveMinRelevance : 0.0001;
    tryPickBatch(eligible.filter((s) => passesIncrementalPrecisionGate(s, minLex)), maxItems);
    return {
      orderedSelected: ordered,
      selectedIds,
      dedupedCount,
      skippedReason: ordered.length === 0 ? "below_threshold" : "",
    };
  }

  // Layer 1: pinned guarantee (up to MAX_PINNED_GUARANTEE, deduped)
  tryPickBatch(eligible.filter((s) => s.entry.pinned), Math.min(MAX_PINNED_GUARANTEE, maxItems));
  // Layer 2: real lexical hits take priority over zero-lexical global preferences
  tryPickBatch(
    eligible.filter((s) => !selectedIds.has(s.entry.id) && (!applyLexicalGate || s.lexicalScore >= effectiveMinRelevance)),
    maxItems,
  );
  // Layer 3: backfill remaining slots with zero-lexical high-confidence global preferences
  if (applyLexicalGate && ordered.length < maxItems) {
    tryPickBatch(
      eligible.filter(
        (s) => !selectedIds.has(s.entry.id) && s.lexicalScore < effectiveMinRelevance && isGuaranteedGlobalPreference(s.entry),
      ),
      maxItems,
    );
  }

  ordered.sort(
    (a, b) =>
      b.score - a.score ||
      Number(Boolean(b.entry.pinned)) - Number(Boolean(a.entry.pinned)) ||
      (Number(b.entry.updatedAt) || 0) - (Number(a.entry.updatedAt) || 0),
  );
  return { orderedSelected: ordered, selectedIds, dedupedCount, skippedReason: "" };
}

/**
 * Build persistent compact catalog of remaining lexical workflows + high-priority global workflows/preferences.
 */
export function buildWorkflowCatalog({
  scored = [],
  selectedEntries = [],
  selectedIds = new Set(),
  maxWorkflowIndex = 8,
  applyLexicalGate = true,
  effectiveMinRelevance = 0.55,
  includeGlobalCatalog = true,
  mode = "collab",
} = {}) {
  if (mode === "autoreply" || maxWorkflowIndex <= 0) {
    return { workflowIndex: [], dedupedCount: 0 };
  }
  const pool = [...selectedEntries];
  const catalogIds = new Set();
  const workflowIndex = [];
  let dedupedCount = 0;

  const appendBatch = (candidates) => {
    if (candidates.length === 0 || workflowIndex.length >= maxWorkflowIndex) return;
    const { kept, deduped } = dedupeScoredMemories(candidates, { existingEntries: pool });
    dedupedCount += deduped.length;
    for (const s of kept) {
      if (workflowIndex.length >= maxWorkflowIndex) break;
      if (selectedIds.has(s.entry.id) || catalogIds.has(s.entry.id)) continue;
      catalogIds.add(s.entry.id);
      pool.push(s.entry);
      workflowIndex.push({ ...s.entry, _score: s.score, _lexicalScore: s.lexicalScore });
    }
  };

  // 1. Lexical workflow hits not already in selected cards
  const wfMinLexical = effectiveMinRelevance * 0.6;
  const sameRepoMinLexical = effectiveMinRelevance * 0.3;
  appendBatch(
    scored.filter((s) => {
      if (selectedIds.has(s.entry.id) || s.entry.kind !== "workflow") return false;
      if (!applyLexicalGate) return true;
      return s.lexicalScore >= wfMinLexical || (s.isSameRepo && (s.lexicalScore >= sameRepoMinLexical || Boolean(s.entry.pinned)));
    }),
  );

  // 2. Always-available global workflow / preference catalog (high-priority, active, unflagged)
  if (includeGlobalCatalog !== false && workflowIndex.length < maxWorkflowIndex) {
    const globalPool = scored.filter((s) => {
      const e = s.entry;
      if (selectedIds.has(e.id) || catalogIds.has(e.id)) return false;
      if (e.status !== "active" || Number(e.flagCount || 0) > 0 || e.scope !== "global") return false;
      if (e.kind !== "workflow" && e.kind !== "preference") return false;
      return Boolean(e.pinned) || Number(e.confidence ?? 0) >= 0.80;
    });
    const sortCatalog = (a, b) =>
      Number(Boolean(b.entry.pinned)) - Number(Boolean(a.entry.pinned)) ||
      Number(b.entry.confidence ?? 0) - Number(a.entry.confidence ?? 0) ||
      b.score - a.score ||
      (Number(b.entry.updatedAt) || 0) - (Number(a.entry.updatedAt) || 0);
    appendBatch(globalPool.filter((s) => s.entry.kind === "workflow").sort(sortCatalog));
    appendBatch(globalPool.filter((s) => s.entry.kind === "preference").sort(sortCatalog));
  }
  return { workflowIndex, dedupedCount };
}

export function truncateLine(text, maxLen) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length <= maxLen ? s : `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatSingleMemoryCard(memory, maxCardChars = 520) {
  const kindLabel = KIND_LABELS[memory.kind] || memory.kind;
  const scopeLabel = memory.scope === "repo" && memory.repoKey ? `仓库:${memory.repoKey}` : "全局";
  const lines = [`- [${memory.id}] (${kindLabel} · ${scopeLabel}${memory.pinned ? " · 置顶" : ""}) ${memory.title}`];
  const triggerCap = Math.min(140, Math.max(48, Math.floor(maxCardChars * 0.3)));
  if (memory.trigger) lines.push(`  适用场景：${truncateLine(memory.trigger, triggerCap)}`);
  const body = String(memory.content || memory.summary || "").trim();
  if (body) {
    const compactBody = body.split("\n").map((l) => l.trim()).filter(Boolean).join(" / ");
    lines.push(`  要点：${truncateLine(compactBody, Math.max(120, maxCardChars - triggerCap - 60))}`);
  }
  if (Array.isArray(memory.antiPatterns) && memory.antiPatterns.length > 0) {
    lines.push(`  避坑禁区：${truncateLine(memory.antiPatterns.join("；"), Math.min(140, Math.max(48, Math.floor(maxCardChars * 0.25))))}`);
  }
  const joined = lines.join("\n");
  return joined.length <= maxCardChars ? joined : `${joined.slice(0, maxCardChars - 1).trimEnd()}…`;
}

export function buildFormattedMemoryResult({
  selected = [],
  workflowIndex = [],
  maxChars = 2400,
  mode = "collab",
  incremental = false,
} = {}) {
  if (incremental) {
    if (!selected || selected.length === 0) return { promptText: "", includedIds: [], includedWorkflowIds: [] };
    const blocks = [
      "【本轮动态召回的长期经验记忆（按当前话题增量补注）】",
      "以下经验与本轮新话题高度相关，请主动遵循；若与现行代码事实冲突，请以当前代码为准并通过 `flag_memory` 标记待复审。",
    ];
    let usedChars = blocks.join("\n").length;
    const includedIds = [];
    for (const mem of selected) {
      const remaining = maxChars - usedChars - 2;
      if (remaining < 100 && includedIds.length > 0) break;
      const card = formatSingleMemoryCard(mem, Math.min(520, Math.max(160, remaining)));
      if (usedChars + card.length + 1 > maxChars && includedIds.length > 0) break;
      blocks.push(card);
      usedChars += card.length + 1;
      includedIds.push(mem.id);
    }
    return { promptText: includedIds.length > 0 ? blocks.join("\n") : "", includedIds, includedWorkflowIds: [] };
  }

  if ((!selected || selected.length === 0) && (!workflowIndex || workflowIndex.length === 0)) {
    return { promptText: "", includedIds: [], includedWorkflowIds: [] };
  }
  const header = mode === "autoreply"
    ? ["【长期经验与个人偏好（参考约束）】", "以下是主人过往沉淀的高置信度偏好与通用规则，回答时请自然遵守（若与当前明确指令冲突，以当前指令为准）："]
    : [
        "【长期经验记忆（跨对话沉淀 · 按相关性自动召回）】",
        "以下为过往协作中沉淀的可复用工作流、避坑教训与工程偏好。请主动遵循并在执行中核验；若发现某条记忆已过时或与最新代码事实冲突，请以当前代码事实为准，并通过 `group-actions` 的 `flag_memory` 标记待复审。",
      ];
  const blocks = [...header];
  const headerLen = blocks.join("\n").length;
  let usedChars = headerLen;
  const hasCatalog = mode !== "autoreply" && workflowIndex.length > 0;
  const reservedCatalog = hasCatalog ? Math.min(Math.floor(maxChars * 0.42), workflowIndex.length * 110 + 70) : 0;
  const detailBudget = hasCatalog ? Math.max(Math.floor(maxChars * 0.58), maxChars - reservedCatalog) : maxChars;
  const perCardCap = Math.min(
    520,
    Math.max(200, Math.floor((detailBudget - headerLen) / Math.max(1, selected.length)) - 6),
  );

  const includedIds = [];
  for (const mem of selected) {
    const remaining = detailBudget - usedChars - 1;
    if (remaining < 120) break;
    const cardCap = Math.min(perCardCap, remaining);
    const card = formatSingleMemoryCard(mem, cardCap);
    if (usedChars + card.length + 1 > detailBudget && includedIds.length > 0) break;
    blocks.push(card);
    usedChars += card.length + 1;
    includedIds.push(mem.id);
  }
  const includedWorkflowIds = [];
  if (hasCatalog) {
    const indexHeader = "\n【更多可用工作流目录（如需完整步骤请用 read_memory 拉取）】";
    if (usedChars + indexHeader.length + 30 <= maxChars) {
      const indexLines = [];
      let indexChars = indexHeader.length;
      for (const wf of workflowIndex) {
        const line = `- [${wf.id}] ${truncateLine(wf.title, 46)}${wf.trigger ? ` — ${truncateLine(wf.trigger, 40)}` : ""}`;
        if (usedChars + indexChars + line.length + 1 > maxChars) break;
        indexLines.push(line);
        indexChars += line.length + 1;
        includedWorkflowIds.push(wf.id);
      }
      if (indexLines.length > 0) blocks.push(indexHeader, ...indexLines);
    }
  }
  return { promptText: blocks.join("\n"), includedIds, includedWorkflowIds };
}

export function formatMemoriesForPrompt(opts = {}) {
  return buildFormattedMemoryResult({ ...opts, incremental: false }).promptText;
}

export function formatIncrementalMemoriesForPrompt(opts = {}) {
  return buildFormattedMemoryResult({ ...opts, incremental: true }).promptText;
}
