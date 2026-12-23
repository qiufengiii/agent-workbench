import { parseSearchTerms } from "../conversation-search.mjs";

const CJK_STOPWORD_LIST = Object.freeze([
  "为什么", "如何", "优化", "修改", "一下", "问题", "处理", "进行", "当前", "现在", "可以", "需要",
  "功能", "实现", "支持", "代码", "文件", "检查", "测试", "查看", "使用", "帮我", "帮忙", "请问",
  "一个", "这个", "那个", "这些", "那些", "什么", "怎么", "已经", "没有", "不是", "或者", "以及",
  "如果", "时候", "相关", "部分", "内容", "我们", "你们", "他们", "就是", "但是", "因为", "所以",
  "然后", "还是", "应该", "可能", "方式", "方法", "情况", "结果", "目前", "是否", "关于", "对于",
  "通过", "所有", "全部",
]);
const ENGLISH_STOPWORD_LIST = Object.freeze([
  "the", "and", "for", "with", "from", "that", "this", "into", "onto", "about", "when", "what",
  "where", "which", "then", "than", "your", "have", "has", "had", "been", "will", "would", "could",
  "should", "just", "only", "also", "more", "some", "such", "are", "was", "were", "not", "but",
  "can", "all", "any", "how", "why", "who", "its", "our", "out", "use", "using", "used",
]);
export const MEMORY_STOPWORDS = new Set([...CJK_STOPWORD_LIST, ...ENGLISH_STOPWORD_LIST]);
const CJK_STOPWORD_SPLIT_RE = new RegExp([...CJK_STOPWORD_LIST].sort((a, b) => b.length - a.length).join("|"), "g");
const GENERIC_TECH_IDS = new Set([
  "utf-8", "content-type", "node_modules", "package-lock", "pull-request", "merge-request",
  "code-review", "group-actions", "auto_high_confidence", "review_all", "auto_all", "repo_knowledge",
  "read_memory", "save_memory", "search_memory", "flag_memory", "lookup_chat", "mr_review",
  "code_review", "http://localhost", "https://localhost",
]);

/** Extract ASCII words (len >= 2) and CJK bigrams with stopword filtering. */
export function extractHybridTokens(text) {
  const lower = String(text || "").toLowerCase();
  const words = new Set();
  const bigrams = new Set();
  for (const t of parseSearchTerms(lower)) {
    if (t.length >= 2 && !MEMORY_STOPWORDS.has(t)) words.add(t);
  }
  for (const token of lower.match(/[a-z0-9][a-z0-9._/-]{1,40}/g) || []) {
    if (!MEMORY_STOPWORDS.has(token)) words.add(token);
    for (const sub of token.split(/[._/-]+/)) {
      if (sub.length >= 2 && !MEMORY_STOPWORDS.has(sub)) words.add(sub);
    }
  }
  const cjkRuns = lower.replace(CJK_STOPWORD_SPLIT_RE, " ").match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    if (run.length <= 6 && !MEMORY_STOPWORDS.has(run)) words.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!MEMORY_STOPWORDS.has(bg)) bigrams.add(bg);
    }
  }
  return { words, bigrams };
}

export function extractFilteredTokenSet(text) {
  const { words, bigrams } = extractHybridTokens(text);
  const out = new Set(words);
  for (const bg of bigrams) out.add(bg);
  return out;
}

export function computeTokenSetMetrics(setA, setB) {
  if (!setA?.size || !setB?.size) return { intersection: 0, union: 0, jaccard: 0, overlap: 0 };
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let intersection = 0;
  for (const tok of small) if (large.has(tok)) intersection++;
  const union = setA.size + setB.size - intersection;
  return { intersection, union, jaccard: union > 0 ? intersection / union : 0, overlap: intersection / small.size };
}

export function normalizeTitleForDedupe(title) {
  return String(title || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "").trim();
}

function normalizeTagSet(tags) {
  const list = Array.isArray(tags) ? tags : typeof tags === "string" ? tags.split(/[,，#]+/) : [];
  const set = new Set();
  for (const raw of list) {
    const clean = String(raw || "").trim().toLowerCase();
    if (clean.length >= 2) set.add(clean);
  }
  return set;
}

function extractStrongTechIds(entry) {
  const repoLower = String(entry?.repoKey || "").trim().toLowerCase();
  const tagsStr = Array.isArray(entry?.tags) ? entry.tags.join(" ") : "";
  const raw = `${entry?.title || ""} ${entry?.summary || ""} ${entry?.trigger || ""} ${String(entry?.content || "").slice(0, 1200)} ${tagsStr}`;
  const ids = new Set();
  const addId = (tok) => {
    const clean = String(tok || "").toLowerCase().replace(/^[$"'`.,:;!?()[\]{}]+|["'`.,:;!?()[\]{}]+$/g, "");
    if (clean.length < 5 || clean.length > 64 || GENERIC_TECH_IDS.has(clean)) return;
    if (repoLower && (clean === repoLower || clean === `/${repoLower}`)) return;
    if (/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(clean) || /^v?\d+(?:\.\d+)+$/.test(clean)) return;
    ids.add(clean);
  };
  for (const re of [
    /\/(?:api|v\d+)\/[a-z0-9_.:/-]+/gi,
    /\/[a-z][a-z0-9_-]*\/[a-z0-9_.:-]+/gi,
    /[a-z][a-z0-9]*(?:_[a-z0-9]+)+/gi,
    /[a-z][a-z0-9]*(?:-[a-z0-9]+)+/gi,
  ]) {
    for (const m of raw.match(re) || []) addId(m);
  }
  return ids;
}

const isStrongApiOrCmdId = (id) => Boolean(id && id.length >= 8 && (id.startsWith("/") || id.includes("_") || id.includes("-")));

function getHeadCombinedText(entry) {
  const summary = String(entry?.summary || "").trim() || String(entry?.content || "").split("\n")[0]?.trim() || "";
  return `${String(entry?.title || "").trim()} ${summary} ${String(entry?.trigger || "").trim()}`.trim();
}

/**
 * Shared near-duplicate classifier used by retrieval clustering, save_memory auto-merge,
 * and memory-distiller create deduplication.
 */
export function areMemoriesNearDuplicate(a, b, opts = {}) {
  if (!a || !b) return { duplicate: false, reason: "" };
  const scopeA = String(a.scope || "global").trim().toLowerCase();
  const scopeB = String(b.scope || "global").trim().toLowerCase();
  if (scopeA !== scopeB) return { duplicate: false, reason: "" };
  if (scopeA === "repo" && String(a.repoKey || "").trim().toLowerCase() !== String(b.repoKey || "").trim().toLowerCase()) {
    return { duplicate: false, reason: "" };
  }

  const kindA = String(a.kind || "").trim().toLowerCase();
  const kindB = String(b.kind || "").trim().toLowerCase();
  const sameKind = Boolean(kindA) && kindA === kindB;
  if (!sameKind && !opts.allowCrossKind) return { duplicate: false, reason: "" };

  // (1) Normalized title equality or strong containment
  const normA = normalizeTitleForDedupe(a.title);
  const normB = normalizeTitleForDedupe(b.title);
  if (normA && normB) {
    if (normA === normB) return { duplicate: true, reason: "exact_title" };
    const minLen = Math.min(normA.length, normB.length);
    const maxLen = Math.max(normA.length, normB.length);
    if (minLen >= 6 && maxLen > 0 && minLen / maxLen >= 0.65 && (normA.includes(normB) || normB.includes(normA))) {
      return { duplicate: true, reason: "title_containment" };
    }
  }

  const title = computeTokenSetMetrics(extractFilteredTokenSet(a.title || ""), extractFilteredTokenSet(b.title || ""));
  const combined = computeTokenSetMetrics(extractFilteredTokenSet(getHeadCombinedText(a)), extractFilteredTokenSet(getHeadCombinedText(b)));
  if (!sameKind) {
    return combined.jaccard >= 0.62 && combined.intersection >= 6
      ? { duplicate: true, reason: `cross_kind_combined(${combined.jaccard.toFixed(2)})` }
      : { duplicate: false, reason: "" };
  }

  // (2) High title lexical overlap with body/title confirmation
  if (title.intersection >= 3 && title.overlap >= 0.55 && (title.jaccard >= 0.30 || combined.overlap >= 0.35)) {
    return { duplicate: true, reason: `title_overlap(${title.overlap.toFixed(2)})` };
  }
  // (3) High combined lexical overlap
  if ((combined.jaccard >= 0.45 && combined.intersection >= 4) || (combined.overlap >= 0.58 && combined.intersection >= 8 && title.overlap >= 0.25)) {
    return { duplicate: true, reason: `combined_overlap(${combined.jaccard.toFixed(2)}/${combined.overlap.toFixed(2)})` };
  }

  const bothHaveContent = Boolean(String(a.content || "").trim()) && Boolean(String(b.content || "").trim());
  const full = bothHaveContent
    ? computeTokenSetMetrics(
        extractFilteredTokenSet(`${getHeadCombinedText(a)} ${String(a.content || "").slice(0, 1200)}`),
        extractFilteredTokenSet(`${getHeadCombinedText(b)} ${String(b.content || "").slice(0, 1200)}`),
      )
    : combined;
  const best = full.intersection > combined.intersection ? full : combined;

  // (4) Same-kind high tag cluster overlap with body confirmation
  const tags = computeTokenSetMetrics(normalizeTagSet(a.tags), normalizeTagSet(b.tags));
  if (tags.intersection >= 2 && tags.jaccard >= 0.50 && best.overlap >= 0.28 && best.intersection >= 10) {
    return { duplicate: true, reason: `tag_cluster(${tags.jaccard.toFixed(2)})` };
  }
  // (5) Same-kind shared strong technical identifiers with body confirmation
  if (best.overlap >= 0.28 && best.intersection >= 12) {
    const techA = extractStrongTechIds(a);
    const techB = extractStrongTechIds(b);
    const shared = [...techA].filter((id) => techB.has(id));
    if (shared.length >= 2 || shared.some(isStrongApiOrCmdId)) {
      return { duplicate: true, reason: `strong_tech_id(${shared[0]})` };
    }
  }
  return { duplicate: false, reason: "" };
}

export function findDuplicateMemoryEntry(candidate, existingEntries = [], opts = {}) {
  if (!candidate || !Array.isArray(existingEntries) || existingEntries.length === 0) {
    return { duplicate: false, matchedId: "", matchedEntry: null, reason: "" };
  }
  const candId = String(candidate.id || "").trim();
  for (const existing of existingEntries) {
    if (!existing || (candId && existing.id === candId)) continue;
    if (!opts.includeInactive && existing.status !== "active" && existing.status !== "pending") continue;
    const check = areMemoriesNearDuplicate(candidate, existing, opts);
    if (check.duplicate) {
      return { duplicate: true, matchedId: existing.id || "", matchedEntry: existing, reason: check.reason };
    }
  }
  return { duplicate: false, matchedId: "", matchedEntry: null, reason: "" };
}

export function dedupeScoredMemories(scoredList = [], { existingEntries = [], strictness = "default" } = {}) {
  const opts = { includeInactive: true, allowCrossKind: strictness === "strict" };
  const pool = Array.isArray(existingEntries) ? existingEntries.filter(Boolean) : [];
  const kept = [];
  const deduped = [];
  for (const item of Array.isArray(scoredList) ? scoredList : []) {
    const entry = item?.entry || item;
    if (!entry) continue;
    const hit = findDuplicateMemoryEntry(entry, pool, opts);
    if (hit.duplicate) {
      deduped.push({ item, entry, matchedId: hit.matchedId, reason: hit.reason });
    } else {
      kept.push(item);
      pool.push(entry);
    }
  }
  return { kept, deduped };
}

function mergeUniqueStrings(baseList, extraList, maxLen) {
  const out = [];
  const seen = new Set();
  for (const raw of [...(Array.isArray(baseList) ? baseList : []), ...(Array.isArray(extraList) ? extraList : [])]) {
    const clean = String(raw || "").replace(/\s+/g, " ").trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= maxLen) break;
  }
  return out;
}

export function mergeMemoryDraftIntoExisting(existing, incoming = {}) {
  const base = existing && typeof existing === "object" ? existing : {};
  const draft = incoming && typeof incoming === "object" ? incoming : {};
  const existingContent = String(base.content || base.summary || "").trim();
  const incomingContent = String(draft.content || draft.summary || "").trim();
  let mergedContent = existingContent;
  if (incomingContent && !existingContent) {
    mergedContent = incomingContent;
  } else if (incomingContent && !existingContent.toLowerCase().includes(incomingContent.toLowerCase())) {
    const existingNorm = existingContent.toLowerCase();
    const freshLines = incomingContent.split("\n").map((l) => l.trim()).filter((l) => l && !existingNorm.includes(l.toLowerCase()));
    if (freshLines.length > 0) mergedContent = `${existingContent}\n\n${freshLines.join("\n")}`.slice(0, 8000);
  }
  const existingTrigger = String(base.trigger || "").trim();
  const incomingTrigger = String(draft.trigger || "").trim();
  const trigger = !existingTrigger
    ? incomingTrigger
    : incomingTrigger && !existingTrigger.toLowerCase().includes(incomingTrigger.toLowerCase())
      ? `${existingTrigger}；${incomingTrigger}`.slice(0, 240)
      : existingTrigger;
  const mergedRoles = mergeUniqueStrings(Array.isArray(base.roles) && base.roles.length ? base.roles : ["all"], draft.roles, 6);
  return {
    kind: base.kind || draft.kind || "workflow",
    scope: base.scope || draft.scope || "global",
    repoKey: base.scope === "global" ? "" : base.repoKey || draft.repoKey || "",
    roles: mergedRoles.includes("all") || mergedRoles.length === 0 ? ["all"] : mergedRoles,
    title: String(base.title || "").trim() || String(draft.title || "").trim(),
    summary: String(base.summary || "").trim() || String(draft.summary || "").trim() || incomingContent.slice(0, 280),
    trigger,
    content: mergedContent || String(base.summary || draft.summary || "").trim(),
    antiPatterns: mergeUniqueStrings(base.antiPatterns, draft.antiPatterns, 10),
    tags: mergeUniqueStrings(base.tags, draft.tags, 16),
    confidence: Math.max(Number(base.confidence ?? 0.8), Number(draft.confidence ?? 0.8)),
    status: base.status || draft.status || "active",
  };
}
