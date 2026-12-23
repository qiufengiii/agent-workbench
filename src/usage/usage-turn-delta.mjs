/**
 * Pure turn-usage delta tracking, recache detection, and cumulative-ledger repair helpers.
 *
 * Prevents session-cumulative provider payloads from inflating single-turn ledger records
 * and identifies real cache rewrites via explicit flags, compactions, cache writes, or
 * expired cache TTL gaps (> 5 minutes).
 */

const CACHE_TTL_MS = 5 * 60_000;
const COLD_CACHE_READ_LIMIT = 1_000_000;
const COLD_INPUT_LIMIT = 500_000;
const RECACHE_MIN_PREV_CONTEXT = 10_000;
const RECACHE_MIN_INPUT = 5_000;
const RECACHE_MAX_HIT_RATE = 0.75;
const ZERO_TOKENS = Object.freeze({ inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 });

const toNonNegInt = (val) => {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

function extractTokens(src = {}) {
  const cacheWriteTokens = toNonNegInt(src.cacheWriteTokens);
  const hasExplicitRead = src.cacheReadTokens !== undefined && src.cacheReadTokens !== null;
  return {
    inputTokens: toNonNegInt(src.inputTokens),
    outputTokens: toNonNegInt(src.outputTokens),
    reasoningTokens: toNonNegInt(src.reasoningTokens ?? src.thinkingTokens),
    cacheWriteTokens,
    cacheReadTokens: hasExplicitRead ? toNonNegInt(src.cacheReadTokens) : Math.max(0, toNonNegInt(src.cachedTokens) - cacheWriteTokens),
  };
}

const sumTokens = (t) => t.inputTokens + t.outputTokens + t.reasoningTokens + t.cacheWriteTokens + t.cacheReadTokens;
const addTokens = (a, b) => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
});
const diffTokens = (curr, prev) => ({
  inputTokens: Math.max(0, curr.inputTokens - prev.inputTokens),
  outputTokens: Math.max(0, curr.outputTokens - prev.outputTokens),
  reasoningTokens: Math.max(0, curr.reasoningTokens - prev.reasoningTokens),
  cacheWriteTokens: Math.max(0, curr.cacheWriteTokens - prev.cacheWriteTokens),
  cacheReadTokens: Math.max(0, curr.cacheReadTokens - prev.cacheReadTokens),
});
const isColdHugeSnapshot = (t) => t.cacheReadTokens > COLD_CACHE_READ_LIMIT || t.inputTokens > COLD_INPUT_LIMIT;
const isMonotonicNonDecreasing = (curr, prev) =>
  curr.inputTokens >= prev.inputTokens &&
  curr.outputTokens >= prev.outputTokens &&
  curr.cacheReadTokens >= prev.cacheReadTokens &&
  sumTokens(curr) >= sumTokens(prev);
const makeTrackerKey = (chatId, memberId, convId) =>
  `${String(chatId || "").trim()}:${String(memberId || "").trim()}:${String(convId || "").trim()}`;

/**
 * Create an in-memory per-conversation watermark and last-turn tracker.
 */
export function createTurnUsageDeltaTracker() {
  return {
    cumulative: new Map(),
    lastTurn: new Map(),
    reset(key = "") {
      if (key) {
        this.cumulative.delete(key);
        this.lastTurn.delete(key);
      } else {
        this.cumulative.clear();
        this.lastTurn.clear();
      }
    },
  };
}

/**
 * Resolve true single-turn token deltas and recached status for ledger recording.
 */
export function resolveLedgerTurnMetrics(
  tracker,
  { chatId = "", memberId = "", conversationId = "", usage = null, compacted = false, recached = false, ts = Date.now() } = {},
) {
  const key = makeTrackerKey(chatId, memberId, conversationId);
  const nowTs = Number.isFinite(Number(ts)) && Number(ts) > 0 ? Math.floor(Number(ts)) : Date.now();
  const raw = extractTokens(usage || {});
  const contextTokens = toNonNegInt(usage?.contextTokens);
  let delta = raw;
  let source = "raw";

  if (usage?.resultIsCumulative) {
    const stepTokens = usage?.stepUsage && typeof usage.stepUsage === "object" ? extractTokens(usage.stepUsage) : null;
    if (stepTokens && sumTokens(stepTokens) > 0) {
      delta = stepTokens;
      source = "step";
      tracker?.cumulative.set(key, { ...raw, ts: nowTs });
    } else {
      const prevCum = tracker?.cumulative.get(key) || null;
      tracker?.cumulative.set(key, { ...raw, ts: nowTs });
      source = "delta";
      if (!prevCum) {
        if (isColdHugeSnapshot(raw)) {
          return { skip: true, reason: "cold_cumulative_snapshot", ...ZERO_TOKENS, recached: false, source: "skip" };
        }
        delta = raw;
      } else {
        delta = diffTokens(raw, prevCum);
        if (sumTokens(delta) === 0) {
          return { skip: true, reason: "zero_cumulative_delta", ...ZERO_TOKENS, recached: false, source: "skip" };
        }
      }
    }
  } else if (tracker?.cumulative.has(key) && sumTokens(delta) > 0) {
    // Advance existing cumulative watermark so subsequent 0-step diffs never double-count this turn.
    tracker.cumulative.set(key, { ...addTokens(tracker.cumulative.get(key), delta), ts: nowTs });
  }

  const prevTurn = tracker?.lastTurn.get(key) || null;
  const promptDenom = delta.inputTokens + delta.cacheWriteTokens + delta.cacheReadTokens;
  const cacheHitRate = promptDenom > 0 ? delta.cacheReadTokens / promptDenom : 0;
  const ttlExpiredRecache = Boolean(
    prevTurn &&
      prevTurn.contextTokens >= RECACHE_MIN_PREV_CONTEXT &&
      nowTs - prevTurn.ts >= CACHE_TTL_MS &&
      delta.inputTokens >= RECACHE_MIN_INPUT &&
      cacheHitRate < RECACHE_MAX_HIT_RATE,
  );
  const resolvedRecached = Boolean(recached || compacted || delta.cacheWriteTokens > 0 || ttlExpiredRecache);

  if (sumTokens(delta) > 0) {
    const nextContext = compacted ? contextTokens : contextTokens > 0 ? contextTokens : prevTurn?.contextTokens || 0;
    tracker?.lastTurn.set(key, { ts: nowTs, contextTokens: nextContext });
  }
  return { skip: false, ...delta, recached: resolvedRecached, source };
}

/**
 * Convert historical cumulative ledger snapshots into single-turn deltas (grouped by chatId:memberId:provider).
 * Keeps cumulative high-water marks isolated from interleaved small non-cumulative turns.
 * Returns { entries, repairedCount, skippedCount } without mutating the input array or objects.
 */
export function repairCumulativeLedgerEntries(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return { entries: [], repairedCount: 0, skippedCount: 0 };
  const indexed = entries
    .map((entry, idx) => ({ entry, idx }))
    .filter((item) => item.entry && typeof item.entry === "object")
    .sort((a, b) => (Number(a.entry.ts) || 0) - (Number(b.entry.ts) || 0) || a.idx - b.idx);

  const cumWatermarkByMember = new Map();
  const prevByMember = new Map();
  const output = [];
  let repairedCount = 0;
  let skippedCount = 0;

  for (const { entry } of indexed) {
    const provider = String(entry.provider || "").trim().toLowerCase();
    const key = `${String(entry.chatId || "").trim()}:${String(entry.memberId || "").trim()}:${provider}`;
    const curr = extractTokens(entry);
    const wm = cumWatermarkByMember.get(key) || null;
    const prev = prevByMember.get(key) || null;

    if (isColdHugeSnapshot(curr)) {
      const base = wm && isMonotonicNonDecreasing(curr, wm) ? wm : !wm && prev && isMonotonicNonDecreasing(curr, prev) ? prev : null;
      cumWatermarkByMember.set(key, curr);
      prevByMember.set(key, curr);
      if (base) {
        const delta = diffTokens(curr, base);
        if (sumTokens(delta) === 0) {
          skippedCount += 1;
          continue;
        }
        output.push({ ...entry, ...delta, recached: Boolean(entry.recached || entry.compacted || delta.cacheWriteTokens > 0) });
        repairedCount += 1;
      } else {
        skippedCount += 1;
      }
      continue;
    }

    if (wm) {
      // Preserve small non-cumulative turn and fold it into the high-water mark so the next snapshot excludes it.
      cumWatermarkByMember.set(key, addTokens(wm, curr));
    } else {
      prevByMember.set(key, curr);
    }
    output.push({ ...entry });
  }
  return { entries: output, repairedCount, skippedCount };
}
