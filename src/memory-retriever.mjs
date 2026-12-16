import { parseSearchTerms } from "./conversation-search.mjs";
import { normalizeRepoKey } from "./memory-store.mjs";

const KIND_LABELS = Object.freeze({
  workflow: "工作流",
  pitfall: "避坑经验",
  preference: "偏好口径",
  repo_knowledge: "仓库约定",
});

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const RECENCY_GRACE_DAYS = 60;
const RECENCY_HALF_LIFE_DAYS = 90;
const MIN_DECAY_FACTOR = 0.55;
const MAX_PINNED_GUARANTEE = 2;
const DEFAULT_MIN_RELEVANCE_SCORE = 0.55;
const FLAG_PENALTY_FACTOR = 0.4;

const CJK_STOPWORD_LIST = Object.freeze([
  "为什么",
  "如何",
  "优化",
  "修改",
  "一下",
  "问题",
  "处理",
  "进行",
  "当前",
  "现在",
  "可以",
  "需要",
  "功能",
  "实现",
  "支持",
  "代码",
  "文件",
  "检查",
  "测试",
  "查看",
  "使用",
  "帮我",
  "帮忙",
  "请问",
  "一个",
  "这个",
  "那个",
  "这些",
  "那些",
  "什么",
  "怎么",
  "已经",
  "没有",
  "不是",
  "或者",
  "以及",
  "如果",
  "时候",
  "相关",
  "部分",
  "内容",
  "我们",
  "你们",
  "他们",
  "就是",
  "但是",
  "因为",
  "所以",
  "然后",
  "还是",
  "应该",
  "可能",
  "方式",
  "方法",
  "情况",
  "结果",
  "目前",
  "是否",
  "关于",
  "对于",
  "通过",
  "所有",
  "全部",
]);

const ENGLISH_STOPWORD_LIST = Object.freeze([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "onto",
  "about",
  "when",
  "what",
  "where",
  "which",
  "then",
  "than",
  "your",
  "have",
  "has",
  "had",
  "been",
  "will",
  "would",
  "could",
  "should",
  "just",
  "only",
  "also",
  "more",
  "some",
  "such",
  "are",
  "was",
  "were",
  "not",
  "but",
  "can",
  "all",
  "any",
  "how",
  "why",
  "who",
  "its",
  "our",
  "out",
  "use",
  "using",
  "used",
]);

export const MEMORY_STOPWORDS = new Set([...CJK_STOPWORD_LIST, ...ENGLISH_STOPWORD_LIST]);
const CJK_STOPWORD_SPLIT_RE = new RegExp(
  [...CJK_STOPWORD_LIST].sort((a, b) => b.length - a.length).join("|"),
  "g",
);

/**
 * Extract ASCII words (len >= 2) and CJK character bigrams so zero-dep local matching
 * handles both Chinese sentences without spaces and technical identifiers gracefully.
 * High-frequency non-discriminative Chinese & English stopwords are filtered out.
 */
export function extractHybridTokens(text) {
  const lower = String(text || "").toLowerCase();
  const words = new Set();
  const bigrams = new Set();

  // Standard whitespace terms & technical tokens
  for (const t of parseSearchTerms(lower)) {
    if (t.length >= 2 && !MEMORY_STOPWORDS.has(t)) words.add(t);
  }
  const asciiMatches = lower.match(/[a-z0-9][a-z0-9._/-]{1,40}/g) || [];
  for (const token of asciiMatches) {
    if (!MEMORY_STOPWORDS.has(token)) words.add(token);
    // Split slash/dash/dot sub-tokens too (e.g. example-server -> example, server)
    for (const sub of token.split(/[._/-]+/)) {
      if (sub.length >= 2 && !MEMORY_STOPWORDS.has(sub)) words.add(sub);
    }
  }

  // Segment CJK runs on high-frequency Chinese stopwords to prevent noisy cross-boundary bigrams
  const cjkCleaned = lower.replace(CJK_STOPWORD_SPLIT_RE, " ");
  const cjkRuns = cjkCleaned.match(/[\u4e00-\u9fff]{2,}/g) || [];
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
  const out = new Set();
  for (const w of words) out.add(w);
  for (const bg of bigrams) out.add(bg);
  return out;
}

export function computeTokenSetMetrics(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) {
    return { intersection: 0, union: 0, jaccard: 0, overlap: 0 };
  }
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let intersection = 0;
  for (const tok of small) {
    if (large.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return {
    intersection,
    union,
    jaccard: union > 0 ? intersection / union : 0,
    overlap: small.size > 0 ? intersection / small.size : 0,
  };
}

const _entryTokensWeak = new WeakMap();
const _entryTokensBySig = new Map();
const MAX_TOKEN_SIG_CACHE = 2048;

function packHybridTokens(toks) {
  if (!toks || (toks.words.size === 0 && toks.bigrams.size === 0)) return null;
  return {
    words: toks.words,
    wordsArr: [...toks.words],
    bigrams: toks.bigrams,
    bigramsArr: [...toks.bigrams],
  };
}

function getEntryTokenSig(entry) {
  const tagsLen = Array.isArray(entry.tags) ? entry.tags.length : 0;
  return `${entry.id || ""}|${entry.updatedAt || 0}|${(entry.trigger || "").length}|${(entry.title || "").length}|${(entry.summary || "").length}|${tagsLen}`;
}

function getCachedEntryTokens(entry) {
  if (!entry || typeof entry !== "object") {
    return { trigger: null, tags: null, title: null, summary: null };
  }
  const trigger = entry.trigger || "";
  const title = entry.title || "";
  const summary = entry.summary || "";
  const tagsRef = entry.tags;
  const tagsLen = Array.isArray(tagsRef) ? tagsRef.length : 0;
  const tagsStr = tagsLen === 0 ? "" : tagsLen === 1 ? String(tagsRef[0] ?? "") : tagsRef.join(" ");

  const weakHit = _entryTokensWeak.get(entry);
  if (
    weakHit &&
    weakHit.updatedAt === entry.updatedAt &&
    weakHit.trigger === trigger &&
    weakHit.title === title &&
    weakHit.summary === summary &&
    weakHit.tagsStr === tagsStr
  ) {
    return weakHit.tokens;
  }

  const sig = getEntryTokenSig(entry);
  const sigHit = _entryTokensBySig.get(sig);
  if (
    sigHit &&
    sigHit.trigger === trigger &&
    sigHit.title === title &&
    sigHit.summary === summary &&
    sigHit.tagsStr === tagsStr
  ) {
    _entryTokensWeak.set(entry, {
      updatedAt: entry.updatedAt,
      trigger,
      title,
      summary,
      tagsStr,
      tokens: sigHit.tokens,
    });
    return sigHit.tokens;
  }

  const tokens = {
    trigger: trigger ? packHybridTokens(extractHybridTokens(trigger)) : null,
    tags: tagsStr ? packHybridTokens(extractHybridTokens(tagsStr)) : null,
    title: title ? packHybridTokens(extractHybridTokens(title)) : null,
    summary: summary ? packHybridTokens(extractHybridTokens(summary)) : null,
  };

  _entryTokensWeak.set(entry, {
    updatedAt: entry.updatedAt,
    trigger,
    title,
    summary,
    tagsStr,
    tokens,
  });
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
    if (qwSize <= twSize) {
      const qArr = queryTokens.wordsArr;
      const tSet = target.words;
      if (qArr) {
        for (let i = 0; i < qArr.length; i++) {
          if (tSet.has(qArr[i])) wordHits++;
        }
      } else {
        for (const w of queryTokens.words) {
          if (tSet.has(w)) wordHits++;
        }
      }
    } else {
      const tArr = target.wordsArr;
      const qSet = queryTokens.words;
      if (tArr) {
        for (let i = 0; i < tArr.length; i++) {
          if (qSet.has(tArr[i])) wordHits++;
        }
      } else {
        for (const w of target.words) {
          if (qSet.has(w)) wordHits++;
        }
      }
    }
    if (wordHits > 0) {
      // Favor precision over query size while rewarding multiple distinct hits
      score += (wordHits / Math.min(qwSize, 8)) * 1.4 + Math.min(0.6, wordHits * 0.15);
    }
  }

  const tbgSize = target.bigrams.size;
  if (qbgSize > 0 && tbgSize > 0) {
    let bgHits = 0;
    if (qbgSize <= tbgSize) {
      const qArr = queryTokens.bigramsArr;
      const tSet = target.bigrams;
      if (qArr) {
        for (let i = 0; i < qArr.length; i++) {
          if (tSet.has(qArr[i])) bgHits++;
        }
      } else {
        for (const bg of queryTokens.bigrams) {
          if (tSet.has(bg)) bgHits++;
        }
      }
    } else {
      const tArr = target.bigramsArr;
      const qSet = queryTokens.bigrams;
      if (tArr) {
        for (let i = 0; i < tArr.length; i++) {
          if (qSet.has(tArr[i])) bgHits++;
        }
      } else {
        for (const bg of target.bigrams) {
          if (qSet.has(bg)) bgHits++;
        }
      }
    }
    if (bgHits > 0) {
      const denom = Math.sqrt(qbgSize * tbgSize) || 1;
      score += (bgHits / denom) * 1.6;
    }
  }

  return score;
}

function computeOverlapScore(queryTokens, targetText) {
  if (!targetText) return 0;
  if (queryTokens.words.size === 0 && queryTokens.bigrams.size === 0) return 0;
  return computeOverlapScoreFromTokens(queryTokens, extractHybridTokens(targetText));
}

// Per-MemoryStore inverted token index invalidated automatically when `memoryStore._revision` changes
const _storeIndexCache = new WeakMap();

function getOrBuildStoreTokenIndex(memoryStore, allEntries) {
  const rev = Number.isInteger(memoryStore?._revision) ? memoryStore._revision : -1;
  const cached = _storeIndexCache.get(memoryStore);
  if (cached && rev >= 0 && cached.rev === rev && cached.len === allEntries.length) {
    return cached;
  }

  const wordPostings = new Map(); // word -> Set<entryId>
  const bigramPostings = new Map(); // bigram -> Set<entryId>
  const addPostings = (toks, entryId) => {
    if (!toks) return;
    for (const w of toks.words) {
      let set = wordPostings.get(w);
      if (!set) {
        set = new Set();
        wordPostings.set(w, set);
      }
      set.add(entryId);
    }
    for (const bg of toks.bigrams) {
      let set = bigramPostings.get(bg);
      if (!set) {
        set = new Set();
        bigramPostings.set(bg, set);
      }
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
  if (memoryStore && typeof memoryStore === "object" && rev >= 0) {
    _storeIndexCache.set(memoryStore, built);
  }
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

function computeRecencyMultiplier(entry, nowMs) {
  if (entry.pinned) return 1.0;
  const refTs = Math.max(Number(entry.lastHitAt || 0), Number(entry.updatedAt || 0), Number(entry.createdAt || 0));
  if (!refTs || refTs >= nowMs) return 1.0;
  const ageDays = (nowMs - refTs) / MS_PER_DAY;
  if (ageDays <= RECENCY_GRACE_DAYS) return 1.0;
  const excessDays = ageDays - RECENCY_GRACE_DAYS;
  const decayed = Math.pow(0.5, excessDays / RECENCY_HALF_LIFE_DAYS);
  return Math.max(MIN_DECAY_FACTOR, decayed);
}

export function computeLexicalRelevance(entry, queryTokens) {
  if (!entry) return 0;
  const resolved =
    typeof queryTokens === "string"
      ? packHybridTokens(extractHybridTokens(queryTokens))
      : queryTokens;
  if (!resolved || (resolved.words.size === 0 && resolved.bigrams.size === 0)) {
    return 0;
  }
  const cachedTokens = getCachedEntryTokens(entry);
  const triggerScore = computeOverlapScoreFromTokens(resolved, cachedTokens.trigger) * 2.5;
  const tagScore = computeOverlapScoreFromTokens(resolved, cachedTokens.tags) * 2.2;
  const titleScore = computeOverlapScoreFromTokens(resolved, cachedTokens.title) * 2.0;
  const summaryScore = computeOverlapScoreFromTokens(resolved, cachedTokens.summary) * 1.3;
  return Math.round((triggerScore + tagScore + titleScore + summaryScore) * 10000) / 10000;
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

  // 3. Lexical + CJK bigram relevance across key fields (uses cached pre-tokenized sets)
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

  // 5. Pinned boost, flag penalty & freshness decay
  if (entry.pinned) {
    score += 1.8;
  }
  if (Number(entry.flagCount || 0) > 0) {
    score *= FLAG_PENALTY_FACTOR;
  }
  score *= computeRecencyMultiplier(entry, nowMs);

  return Math.round(score * 10000) / 10000;
}

function truncateLine(text, maxLen) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function formatSingleMemoryCard(memory, maxCardChars = 520) {
  const kindLabel = KIND_LABELS[memory.kind] || memory.kind;
  const scopeLabel = memory.scope === "repo" && memory.repoKey ? `仓库:${memory.repoKey}` : "全局";
  const lines = [`- [${memory.id}] (${kindLabel} · ${scopeLabel}${memory.pinned ? " · 置顶" : ""}) ${memory.title}`];
  if (memory.trigger) {
    lines.push(`  适用场景：${truncateLine(memory.trigger, 140)}`);
  }
  const body = String(memory.content || memory.summary || "").trim();
  if (body) {
    const compactBody = body
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" / ");
    lines.push(`  要点：${truncateLine(compactBody, Math.max(140, maxCardChars - 180))}`);
  }
  if (Array.isArray(memory.antiPatterns) && memory.antiPatterns.length > 0) {
    lines.push(`  避坑禁区：${truncateLine(memory.antiPatterns.join("；"), 140)}`);
  }
  const joined = lines.join("\n");
  if (joined.length <= maxCardChars) return joined;
  return `${joined.slice(0, maxCardChars - 1).trimEnd()}…`;
}

export function formatMemoriesForPrompt({
  selected = [],
  workflowIndex = [],
  maxChars = 1800,
  mode = "collab",
} = {}) {
  if ((!selected || selected.length === 0) && (!workflowIndex || workflowIndex.length === 0)) {
    return "";
  }

  const header =
    mode === "autoreply"
      ? [
          "【长期经验与个人偏好（参考约束）】",
          "以下是主人过往沉淀的高置信度偏好与通用规则，回答时请自然遵守（若与当前明确指令冲突，以当前指令为准）：",
        ]
      : [
          "【长期经验记忆（跨对话沉淀 · 按相关性自动召回）】",
          "以下为过往协作中沉淀的可复用工作流、避坑教训与工程偏好。请主动遵循并在执行中核验；若发现某条记忆已过时或与最新代码事实冲突，请以当前代码事实为准，并通过 `group-actions` 的 `flag_memory` 标记待复审。",
        ];

  const blocks = [...header];
  let usedChars = blocks.join("\n").length;

  const detailBudget =
    workflowIndex.length > 0 ? Math.floor(maxChars * 0.78) : maxChars;

  const includedDetailIds = [];
  for (const mem of selected) {
    const remaining = detailBudget - usedChars - 2;
    if (remaining < 120) break;
    const card = formatSingleMemoryCard(mem, Math.min(560, remaining));
    if (usedChars + card.length + 1 > detailBudget && includedDetailIds.length > 0) break;
    blocks.push(card);
    usedChars += card.length + 1;
    includedDetailIds.push(mem.id);
  }

  if (mode !== "autoreply" && workflowIndex.length > 0) {
    const indexHeader = "\n【更多可用工作流目录（如需完整步骤请用 read_memory 拉取）】";
    if (usedChars + indexHeader.length + 40 <= maxChars) {
      const indexLines = [];
      let indexChars = indexHeader.length;
      for (const wf of workflowIndex) {
        const line = `- [${wf.id}] ${truncateLine(wf.title, 70)}${wf.trigger ? `（适用：${truncateLine(wf.trigger, 70)}）` : ""}`;
        if (usedChars + indexChars + line.length + 1 > maxChars) break;
        indexLines.push(line);
        indexChars += line.length + 1;
      }
      if (indexLines.length > 0) {
        blocks.push(indexHeader, ...indexLines);
      }
    }
  }

  return blocks.join("\n");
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
    maxWorkflowIndex = 3,
    maxChars = 1800,
    minRelevanceScore = DEFAULT_MIN_RELEVANCE_SCORE,
    includePending = false,
    mode = "collab",
    nowMs = Date.now(),
  } = {},
) {
  if (!memoryStore) {
    return { selected: [], workflowIndex: [], promptText: "", injectedIds: [], totalMatched: 0 };
  }

  const normalizedRepo = repoKey ? normalizeRepoKey(repoKey, memoryStore.repoMap) : "";
  const repoLower = normalizedRepo.toLowerCase();
  const roleLower = String(role || "").trim().toLowerCase();
  const allowedKinds = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds.map((k) => String(k).toLowerCase())) : null;
  const scopeOnly = String(scopeFilter || "").trim().toLowerCase();
  const hasRawQuery = String(query || "").trim().length > 0;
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

    if (allowedKinds && !allowedKinds.has(String(entry.kind || "").toLowerCase())) {
      return false;
    }

    if (scopeOnly === "global" && entry.scope !== "global") return false;
    if (scopeOnly === "repo" && entry.scope !== "repo") return false;

    if (entry.scope === "repo") {
      if (!repoLower) return false;
      if (String(entry.repoKey || "").toLowerCase() !== repoLower) return false;
    }

    if (roleLower && roleLower !== "all") {
      const roles = Array.isArray(entry.roles) && entry.roles.length > 0 ? entry.roles : ["all"];
      if (!roles.includes("all") && !roles.includes(roleLower)) return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return { selected: [], workflowIndex: [], promptText: "", injectedIds: [], totalMatched: 0 };
  }

  const rawQueryTokens = extractHybridTokens(query);
  const queryTokens = {
    words: rawQueryTokens.words,
    wordsArr: [...rawQueryTokens.words],
    bigrams: rawQueryTokens.bigrams,
    bigramsArr: [...rawQueryTokens.bigrams],
  };
  const hasQueryTokens = queryTokens.words.size > 0 || queryTokens.bigrams.size > 0;

  // Use per-store inverted token index to identify entries with non-zero lexical overlap
  // while still computing exact arithmetic base score for non-overlapping entries (100% score parity).
  let lexicalHitIds = null;
  if (hasQueryTokens && allEntries.length >= 16 && Number.isInteger(memoryStore?._revision)) {
    const storeIdx = getOrBuildStoreTokenIndex(memoryStore, allEntries);
    lexicalHitIds = new Set();
    for (const w of queryTokens.words) {
      const posting = storeIdx.wordPostings.get(w);
      if (posting) {
        for (const id of posting) lexicalHitIds.add(id);
      }
    }
    for (const bg of queryTokens.bigrams) {
      const posting = storeIdx.bigramPostings.get(bg);
      if (posting) {
        for (const id of posting) lexicalHitIds.add(id);
      }
    }
  }

  // 2. Score all candidates (preserving pure lexicalScore for relevance gating)
  const scored = candidates.map((entry) => {
    const skipLexical = !hasQueryTokens || (lexicalHitIds !== null && !lexicalHitIds.has(entry.id));
    const lexicalScore = skipLexical ? 0 : computeLexicalRelevance(entry, queryTokens);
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
    return { entry, score, lexicalScore, isSameRepo };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(Boolean(b.entry.pinned)) - Number(Boolean(a.entry.pinned)) ||
      (Number(b.entry.updatedAt) || 0) - (Number(a.entry.updatedAt) || 0),
  );

  const applyLexicalGate = hasRawQuery && effectiveMinRelevance > 0;
  const isGuaranteedGlobalPreference = (entry) =>
    entry.scope === "global" &&
    entry.kind === "preference" &&
    Number(entry.confidence ?? 0) >= 0.9 &&
    !(Number(entry.flagCount || 0) > 0);

  // 3. Pinned guarantee (up to MAX_PINNED_GUARANTEE) + relevance-gated Top-K fill
  const selectedIds = new Set();
  const orderedSelectedEntries = [];

  const pinnedPool = scored.filter((s) => s.entry.pinned).slice(0, Math.min(MAX_PINNED_GUARANTEE, maxItems));
  for (const s of pinnedPool) {
    selectedIds.add(s.entry.id);
    orderedSelectedEntries.push(s);
  }

  for (const s of scored) {
    if (orderedSelectedEntries.length >= maxItems) break;
    if (selectedIds.has(s.entry.id)) continue;
    if (applyLexicalGate && s.lexicalScore < effectiveMinRelevance && !isGuaranteedGlobalPreference(s.entry)) {
      continue;
    }
    selectedIds.add(s.entry.id);
    orderedSelectedEntries.push(s);
  }

  // Re-sort selected by score descending
  orderedSelectedEntries.sort((a, b) => b.score - a.score);

  const selected = orderedSelectedEntries
    .map(({ entry, score, lexicalScore }) => {
      const full = memoryStore.getMemory(entry.id) || entry;
      return { ...full, _score: score, _lexicalScore: lexicalScore };
    })
    .filter(Boolean);

  // 4. Progressive disclosure: remaining relevant workflow entries as lightweight index
  const workflowIndex = [];
  if (maxWorkflowIndex > 0) {
    const wfMinLexical = effectiveMinRelevance * 0.6;
    const sameRepoMinLexical = effectiveMinRelevance * 0.3;
    for (const s of scored) {
      if (workflowIndex.length >= maxWorkflowIndex) break;
      if (selectedIds.has(s.entry.id)) continue;
      if (s.entry.kind !== "workflow") continue;
      if (applyLexicalGate) {
        const passWfGate =
          s.lexicalScore >= wfMinLexical ||
          (s.isSameRepo && (s.lexicalScore >= sameRepoMinLexical || Boolean(s.entry.pinned)));
        if (!passWfGate) continue;
      }
      workflowIndex.push({ ...s.entry, _score: s.score, _lexicalScore: s.lexicalScore });
    }
  }

  const promptText = formatMemoriesForPrompt({
    selected,
    workflowIndex,
    maxChars,
    mode,
  });

  const totalMatched = applyLexicalGate
    ? scored.filter(
        (s) => s.entry.pinned || isGuaranteedGlobalPreference(s.entry) || s.lexicalScore >= effectiveMinRelevance,
      ).length
    : candidates.length;

  const injectedIds = selected.map((m) => m.id);
  return {
    selected,
    workflowIndex,
    promptText,
    injectedIds,
    totalMatched,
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
