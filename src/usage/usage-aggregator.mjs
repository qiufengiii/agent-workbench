/**
 * Pure aggregation functions for token usage summaries and chat detail views.
 */
import { normalizeModelId } from "./pricing-catalog.mjs";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;

export const VALID_RANGES = Object.freeze({ "24h": DAY_MS, "7d": 7 * DAY_MS, "30d": 30 * DAY_MS });
export const VALID_BUCKETS = Object.freeze({ "15m": 15 * MIN_MS, "30m": 30 * MIN_MS, "1h": HOUR_MS, "1d": DAY_MS });
const TOKEN_KINDS = Object.freeze(["cacheWrite", "input", "reasoning", "output", "cacheRead"]);
const KIND_ALIASES = Object.freeze({
  input: "input",
  inputtokens: "input",
  output: "output",
  outputtokens: "output",
  reasoning: "reasoning",
  reasoningtokens: "reasoning",
  thinking: "reasoning",
  cachewrite: "cacheWrite",
  cache_write: "cacheWrite",
  cachewritetokens: "cacheWrite",
  cacheread: "cacheRead",
  cache_read: "cacheRead",
  cachereadtokens: "cacheRead",
});

function roundNum(val, digits = 6) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function computeCacheHitRate(inputTokens, cacheWriteTokens, cacheReadTokens) {
  const denom = inputTokens + cacheWriteTokens + cacheReadTokens;
  return denom <= 0 ? 0 : roundNum(cacheReadTokens / denom, 4);
}

function formatDayKey(tsMs) {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatBucketLabel(tsMs, bucket, range) {
  const d = new Date(tsMs);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  if (bucket === "1d") return `${mm}-${dd}`;
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return range === "24h" ? `${hh}:${mi}` : `${mm}-${dd} ${hh}:${mi}`;
}

export function parseKinds(kindsSpec) {
  const raw = String(kindsSpec || "non_cache_read").trim().toLowerCase();
  if (raw === "all") return [...TOKEN_KINDS];
  if (!raw || raw === "non_cache_read" || raw === "effective") {
    return ["cacheWrite", "input", "reasoning", "output"];
  }
  const picked = [];
  const seen = new Set();
  for (const part of raw.split(",")) {
    const mapped = KIND_ALIASES[part.trim().replace(/-/g, "_")];
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      picked.push(mapped);
    }
  }
  return picked.length > 0 ? picked : ["cacheWrite", "input", "reasoning", "output"];
}

function sumSelectedKinds(entry, kinds) {
  let sum = 0;
  for (const k of kinds) {
    if (k === "input") sum += entry.inputTokens;
    else if (k === "output") sum += entry.outputTokens;
    else if (k === "reasoning") sum += entry.reasoningTokens;
    else if (k === "cacheWrite") sum += entry.cacheWriteTokens;
    else if (k === "cacheRead") sum += entry.cacheReadTokens;
  }
  return sum;
}

function effectiveOf(e) {
  return e.inputTokens + e.outputTokens + e.reasoningTokens + e.cacheWriteTokens;
}

function totalOf(e) {
  return effectiveOf(e) + e.cacheReadTokens;
}

export function aggregateTotals(entries, pricing) {
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let rawUsd = 0;
  let rawRecache = 0;
  const chatSet = new Set();

  for (const e of entries) {
    const cost = pricing.estimateCost(e, e.model, { recached: e.recached });
    inputTokens += e.inputTokens;
    outputTokens += e.outputTokens;
    reasoningTokens += e.reasoningTokens;
    cacheWriteTokens += e.cacheWriteTokens;
    cacheReadTokens += e.cacheReadTokens;
    rawUsd += cost.rawTotalUsd;
    rawRecache += cost.rawRecacheCostUsd;
    if (e.chatId) chatSet.add(e.chatId);
  }
  const effectiveTokens = inputTokens + outputTokens + reasoningTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheWriteTokens,
    cacheReadTokens,
    totalTokens: effectiveTokens + cacheReadTokens,
    effectiveTokens,
    estimatedCostUsd: roundNum(rawUsd, 6),
    estimatedCostCny: roundNum(rawUsd * pricing.getUsdToCny(), 6),
    cacheHitRate: computeCacheHitRate(inputTokens, cacheWriteTokens, cacheReadTokens),
    recacheCostUsd: roundNum(rawRecache, 6),
    turns: entries.length,
    chats: chatSet.size,
  };
}

export function buildUsageSummary(entries, pricing, { range = "24h", bucket = "", kinds = "non_cache_read", provider = "", model = "", project = "", endMs }) {
  const resolvedRange = Object.hasOwn(VALID_RANGES, range) ? range : "24h";
  const rangeMs = VALID_RANGES[resolvedRange];
  const resolvedBucket = Object.hasOwn(VALID_BUCKETS, bucket) ? bucket : resolvedRange === "24h" ? "1h" : "1d";
  const bucketMs = VALID_BUCKETS[resolvedBucket];
  const selectedKinds = parseKinds(kinds);

  const normFilter = (v) => {
    const s = String(v ?? "").trim();
    return !s || s.toLowerCase() === "all" ? "" : s;
  };
  const filterProvider = normFilter(provider).toLowerCase();
  const rawFilterModel = normFilter(model);
  const filterModel = rawFilterModel ? normalizeModelId(rawFilterModel) : "";
  const filterProject = normFilter(project);

  const rangeStart = endMs - rangeMs;
  const inRange = entries.filter((e) => e.ts >= rangeStart && e.ts <= endMs);

  const providerSet = new Set();
  const modelSet = new Set();
  const projectSet = new Set();
  for (const e of inRange) {
    if (e.provider) providerSet.add(e.provider);
    if (e.model) modelSet.add(e.model);
    if (e.projectId) projectSet.add(e.projectId);
  }

  const filtered = inRange.filter(
    (e) =>
      (!filterProvider || e.provider === filterProvider) &&
      (!filterModel || e.model === filterModel) &&
      (!filterProject || e.projectId === filterProject),
  );

  const windowStart = Math.floor(rangeStart / bucketMs) * bucketMs;
  const windowEnd = Math.ceil((endMs + 1) / bucketMs) * bucketMs;
  const bucketCount = Math.max(1, Math.round((windowEnd - windowStart) / bucketMs));
  const series = Array.from({ length: bucketCount }, (_, i) => {
    const ts = windowStart + i * bucketMs;
    return {
      ts,
      endTs: ts + bucketMs,
      label: formatBucketLabel(ts, resolvedBucket, resolvedRange),
      total: 0,
      byKind: { cacheWrite: 0, input: 0, reasoning: 0, output: 0, cacheRead: 0 },
      byModel: {},
      _rawUsd: 0,
    };
  });

  const daySet = new Set();
  for (let t = rangeStart; t <= endMs; t += DAY_MS) daySet.add(formatDayKey(t));
  daySet.add(formatDayKey(endMs));
  const days = [...daySet].sort();
  const dayIndexMap = new Map(days.map((d, idx) => [d, idx]));
  const hours = Array.from({ length: 24 }, (_, h) => h);

  const providerMap = new Map();
  const modelMap = new Map();
  const chatMap = new Map();
  const cellMap = new Map();

  for (const e of filtered) {
    const cost = pricing.estimateCost(e, e.model, { recached: e.recached });
    const totalTok = totalOf(e);
    const effTok = effectiveOf(e);
    const selectedTok = sumSelectedKinds(e, selectedKinds);

    const slot = series[Math.min(series.length - 1, Math.max(0, Math.floor((e.ts - windowStart) / bucketMs)))];
    slot.total += selectedTok;
    slot.byKind.cacheWrite += e.cacheWriteTokens;
    slot.byKind.input += e.inputTokens;
    slot.byKind.reasoning += e.reasoningTokens;
    slot.byKind.output += e.outputTokens;
    slot.byKind.cacheRead += e.cacheReadTokens;
    slot.byModel[e.model] = (slot.byModel[e.model] || 0) + selectedTok;
    slot._rawUsd += cost.rawTotalUsd;

    let pRec = providerMap.get(e.provider);
    if (!pRec) {
      pRec = { provider: e.provider, input: 0, cacheWrite: 0, cacheRead: 0, totalTokens: 0, rawUsd: 0, rawRecache: 0, models: new Map() };
      providerMap.set(e.provider, pRec);
    }
    pRec.input += e.inputTokens;
    pRec.cacheWrite += e.cacheWriteTokens;
    pRec.cacheRead += e.cacheReadTokens;
    pRec.totalTokens += totalTok;
    pRec.rawUsd += cost.rawTotalUsd;
    pRec.rawRecache += cost.rawRecacheCostUsd;
    const pm = pRec.models.get(e.model) || { model: e.model, displayName: cost.displayName, totalTokens: 0, rawUsd: 0, turns: 0 };
    pm.totalTokens += totalTok;
    pm.rawUsd += cost.rawTotalUsd;
    pm.turns += 1;
    pRec.models.set(e.model, pm);

    let mRec = modelMap.get(e.model);
    if (!mRec) {
      mRec = {
        model: e.model,
        displayName: cost.displayName,
        provider: e.provider,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        effectiveTokens: 0,
        rawUsd: 0,
        rawRecache: 0,
        turns: 0,
      };
      modelMap.set(e.model, mRec);
    }
    mRec.inputTokens += e.inputTokens;
    mRec.outputTokens += e.outputTokens;
    mRec.reasoningTokens += e.reasoningTokens;
    mRec.cacheWriteTokens += e.cacheWriteTokens;
    mRec.cacheReadTokens += e.cacheReadTokens;
    mRec.totalTokens += totalTok;
    mRec.effectiveTokens += effTok;
    mRec.rawUsd += cost.rawTotalUsd;
    mRec.rawRecache += cost.rawRecacheCostUsd;
    mRec.turns += 1;

    const cKey = e.chatId || "(unscoped)";
    let cRec = chatMap.get(cKey);
    if (!cRec) {
      cRec = { chatId: cKey, title: e.chatTitle, projectId: e.projectId, provider: e.provider, totalTokens: 0, ownTokens: 0, workerTokens: 0, rawUsd: 0, turns: 0, lastAt: 0 };
      chatMap.set(cKey, cRec);
    }
    if (e.chatTitle && e.ts >= cRec.lastAt) cRec.title = e.chatTitle;
    if (e.projectId && !cRec.projectId) cRec.projectId = e.projectId;
    cRec.totalTokens += totalTok;
    if (e.role === "moderator") cRec.ownTokens += totalTok;
    else cRec.workerTokens += totalTok;
    cRec.rawUsd += cost.rawTotalUsd;
    cRec.turns += 1;
    if (e.ts > cRec.lastAt) {
      cRec.lastAt = e.ts;
      cRec.provider = e.provider;
    }

    const dayIndex = dayIndexMap.get(formatDayKey(e.ts));
    if (dayIndex !== undefined) {
      const hour = new Date(e.ts).getHours();
      const key = `${dayIndex}:${hour}`;
      const cell = cellMap.get(key) || { dayIndex, hour, tokens: 0, rawUsd: 0 };
      cell.tokens += selectedTok;
      cell.rawUsd += cost.rawTotalUsd;
      cellMap.set(key, cell);
    }
  }

  const cells = [];
  let maxTokens = 0;
  for (let dayIndex = 0; dayIndex < days.length; dayIndex++) {
    for (const hour of hours) {
      const hit = cellMap.get(`${dayIndex}:${hour}`);
      const tokens = hit ? hit.tokens : 0;
      if (tokens > maxTokens) maxTokens = tokens;
      cells.push({ dayIndex, hour, tokens, costUsd: hit ? roundNum(hit.rawUsd, 6) : 0 });
    }
  }

  return {
    ok: true,
    range: resolvedRange,
    bucket: resolvedBucket,
    generatedAt: endMs,
    totals: aggregateTotals(filtered, pricing),
    series: series.map(({ _rawUsd, ...rest }) => ({ ...rest, costUsd: roundNum(_rawUsd, 6) })),
    byProvider: [...providerMap.values()]
      .map((p) => ({
        provider: p.provider,
        totalTokens: p.totalTokens,
        costUsd: roundNum(p.rawUsd, 6),
        cacheHitRate: computeCacheHitRate(p.input, p.cacheWrite, p.cacheRead),
        recacheCostUsd: roundNum(p.rawRecache, 6),
        topModels: [...p.models.values()]
          .sort((a, b) => b.totalTokens - a.totalTokens)
          .slice(0, 5)
          .map((m) => ({ model: m.model, displayName: m.displayName, totalTokens: m.totalTokens, costUsd: roundNum(m.rawUsd, 6), turns: m.turns })),
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens),
    byModel: [...modelMap.values()]
      .map(({ rawUsd, rawRecache, ...m }) => ({
        ...m,
        costUsd: roundNum(rawUsd, 6),
        costCny: roundNum(rawUsd * pricing.getUsdToCny(), 6),
        cacheHitRate: computeCacheHitRate(m.inputTokens, m.cacheWriteTokens, m.cacheReadTokens),
        recacheCostUsd: roundNum(rawRecache, 6),
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens),
    topChats: [...chatMap.values()]
      .map(({ rawUsd, ...c }) => ({ ...c, costUsd: roundNum(rawUsd, 6) }))
      .sort((a, b) => b.totalTokens - a.totalTokens),
    heatmap: { days, hours, cells, maxTokens },
    availableFilters: {
      providers: [...providerSet].sort(),
      models: [...modelSet].sort(),
      projects: [...projectSet].sort(),
    },
  };
}

export function buildChatDetail(entries, pricing, chatId) {
  const target = String(chatId || "").trim();
  const matched = entries.filter((e) => e.chatId === target).sort((a, b) => a.ts - b.ts);
  let title = "";
  let projectId = "";
  let ownTokens = 0;
  let workerTokens = 0;
  const memberMap = new Map();
  const turns = [];

  for (const e of matched) {
    if (e.chatTitle) title = e.chatTitle;
    if (e.projectId) projectId = e.projectId;
    const cost = pricing.estimateCost(e, e.model, { recached: e.recached });
    const totalTok = totalOf(e);
    const newTokens = effectiveOf(e);
    const isWorker = e.role !== "moderator";
    const wTok = isWorker ? totalTok : 0;
    if (isWorker) workerTokens += totalTok;
    else ownTokens += totalTok;

    const mKey = e.memberId || `${e.role}:${e.model}`;
    const mRec = memberMap.get(mKey) || { memberId: e.memberId || mKey, label: e.memberLabel, role: e.role, provider: e.provider, model: e.model, tokens: 0, rawUsd: 0, turns: 0 };
    mRec.tokens += totalTok;
    mRec.rawUsd += cost.rawTotalUsd;
    mRec.turns += 1;
    mRec.model = e.model;
    memberMap.set(mKey, mRec);

    turns.push({
      turnId: e.turnId,
      ts: e.ts,
      memberId: e.memberId,
      role: e.role,
      model: e.model,
      inputTokens: e.inputTokens,
      outputTokens: e.outputTokens,
      reasoningTokens: e.reasoningTokens,
      cacheWriteTokens: e.cacheWriteTokens,
      cacheReadTokens: e.cacheReadTokens,
      newTokens,
      workerTokens: wTok,
      contextTokens: e.contextTokens,
      contextWindowMax: e.contextWindowMax,
      contextPct: e.contextWindowMax > 0 ? Math.min(100, roundNum((e.contextTokens / e.contextWindowMax) * 100, 1)) : 0,
      compacted: e.compacted,
      recached: e.recached,
      costUsd: cost.totalUsd,
    });
  }

  return {
    ok: true,
    chatId: target,
    title,
    projectId,
    totals: aggregateTotals(matched, pricing),
    ownVsWorkers: {
      ownTokens,
      workerTokens,
      members: [...memberMap.values()]
        .map(({ rawUsd, ...m }) => ({ ...m, costUsd: roundNum(rawUsd, 6) }))
        .sort((a, b) => b.tokens - a.tokens),
    },
    turns,
  };
}
