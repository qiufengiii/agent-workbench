/**
 * Fixed-Capacity Ring Buffer Performance & Token Telemetry Collector.
 *
 * Tracks per-turn latency (acquire, TTFT, total), session pool hit rates,
 * prompt token savings, and SSE delta compression with bounded memory usage
 * (default 200 turns) and zero external dependencies.
 *
 * Pure Node 22 ESM.
 */

export const DEFAULT_METRICS_CAPACITY = 200;
export const DEFAULT_RECENT_TURNS_LIMIT = 20;

const VALID_HIT_TYPES = new Set(["warm", "standby", "cold"]);

function roundMetric(value, decimals = 2) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function toOptionalNonNegNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function normalizeHitType(value) {
  const clean = String(value || "").trim().toLowerCase();
  return VALID_HIT_TYPES.has(clean) ? clean : "unknown";
}

function normalizeLabel(value, fallback = "unknown") {
  const clean = String(value || "").trim();
  return clean || fallback;
}

/**
 * Compute continuous percentile (R-7 linear interpolation) over a pre-sorted ascending array.
 */
export function computePercentile(sortedValues, percentile) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return roundMetric(sortedValues[0]);
  const p = Math.max(0, Math.min(100, Number(percentile) || 0));
  const pos = (p / 100) * (sortedValues.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return roundMetric(sortedValues[lo]);
  const weight = pos - lo;
  return roundMetric(sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * weight);
}

function summarizeSeries(values) {
  if (!values.length) {
    return { count: 0, p50: 0, p95: 0, avg: 0, min: 0, max: 0 };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i];
  return {
    count: sorted.length,
    p50: computePercentile(sorted, 50),
    p95: computePercentile(sorted, 95),
    avg: roundMetric(sum / sorted.length),
    min: roundMetric(sorted[0]),
    max: roundMetric(sorted[sorted.length - 1]),
  };
}

function avgOf(values) {
  if (!values.length) return 0;
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i];
  return roundMetric(sum / values.length);
}

function aggregateEntries(entries) {
  const ttftValues = [];
  const totalValues = [];
  const acquireValues = [];
  const warmAcquireValues = [];
  const standbyAcquireValues = [];
  const hotAcquireValues = [];
  const coldAcquireValues = [];

  let warmHits = 0;
  let standbyHits = 0;
  let coldHits = 0;
  let unknownHits = 0;
  let fastPathUsedCount = 0;

  let promptEstimatedTotal = 0;
  let promptLegacyTotal = 0;
  let snapshotTokensTotal = 0;
  let promptEstimatedCount = 0;
  let promptLegacyCount = 0;
  let snapshotTokensCount = 0;
  let perTurnSavedPctSum = 0;
  let perTurnSavedPctCount = 0;

  let sseDeltaBytesTotal = 0;
  let sseEquivalentFullBytesTotal = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];

    if (e.ttftMs !== null) ttftValues.push(e.ttftMs);
    if (e.totalMs !== null) totalValues.push(e.totalMs);
    if (e.acquireMs !== null) {
      acquireValues.push(e.acquireMs);
      if (e.hitType === "warm") {
        warmAcquireValues.push(e.acquireMs);
        hotAcquireValues.push(e.acquireMs);
      } else if (e.hitType === "standby") {
        standbyAcquireValues.push(e.acquireMs);
        hotAcquireValues.push(e.acquireMs);
      } else if (e.hitType === "cold") {
        coldAcquireValues.push(e.acquireMs);
      }
    }

    if (e.hitType === "warm") warmHits++;
    else if (e.hitType === "standby") standbyHits++;
    else if (e.hitType === "cold") coldHits++;
    else unknownHits++;

    if (e.fastPathUsed) fastPathUsedCount++;

    if (e.promptEstimatedTokens !== null) {
      promptEstimatedTotal += e.promptEstimatedTokens;
      promptEstimatedCount++;
    }
    if (e.promptLegacyTokens !== null) {
      promptLegacyTotal += e.promptLegacyTokens;
      promptLegacyCount++;
    }
    if (e.snapshotTokens !== null) {
      snapshotTokensTotal += e.snapshotTokens;
      snapshotTokensCount++;
    }
    if (e.promptLegacyTokens !== null && e.promptLegacyTokens > 0 && e.promptEstimatedTokens !== null) {
      const turnSavedPct = ((e.promptLegacyTokens - e.promptEstimatedTokens) / e.promptLegacyTokens) * 100;
      perTurnSavedPctSum += turnSavedPct;
      perTurnSavedPctCount++;
    }

    if (e.sseDeltaBytes !== null) sseDeltaBytesTotal += e.sseDeltaBytes;
    if (e.sseEquivalentFullBytes !== null) sseEquivalentFullBytesTotal += e.sseEquivalentFullBytes;
  }

  const ttft = summarizeSeries(ttftValues);
  const total = summarizeSeries(totalValues);
  const acquireSeries = summarizeSeries(acquireValues);

  const knownHitTotal = warmHits + standbyHits + coldHits;
  const prewarmHitRatePct =
    knownHitTotal > 0 ? roundMetric(((warmHits + standbyHits) / knownHitTotal) * 100) : 0;
  const warmHitRatePct = knownHitTotal > 0 ? roundMetric((warmHits / knownHitTotal) * 100) : 0;

  const fastPathRatePct = entries.length > 0 ? roundMetric((fastPathUsedCount / entries.length) * 100) : 0;

  const promptSavedTotal = Math.max(0, promptLegacyTotal - promptEstimatedTotal);
  const promptTokenSavedPct =
    promptLegacyTotal > 0
      ? roundMetric(((promptLegacyTotal - promptEstimatedTotal) / promptLegacyTotal) * 100)
      : 0;
  const avgTurnPromptSavedPct =
    perTurnSavedPctCount > 0 ? roundMetric(perTurnSavedPctSum / perTurnSavedPctCount) : 0;

  const sseSavedBytesTotal = Math.max(0, sseEquivalentFullBytesTotal - sseDeltaBytesTotal);
  const sseBandwidthSavedPct =
    sseEquivalentFullBytesTotal > 0
      ? roundMetric(
          Math.max(0, ((sseEquivalentFullBytesTotal - sseDeltaBytesTotal) / sseEquivalentFullBytesTotal) * 100),
        )
      : 0;
  const sseCompressionRatio =
    sseEquivalentFullBytesTotal > 0 && sseDeltaBytesTotal > 0
      ? roundMetric(sseEquivalentFullBytesTotal / sseDeltaBytesTotal)
      : 0;

  const avgWarmAcquireMs = avgOf(warmAcquireValues);
  const avgStandbyAcquireMs = avgOf(standbyAcquireValues);
  const avgHotAcquireMs = avgOf(hotAcquireValues);
  const avgColdAcquireMs = avgOf(coldAcquireValues);

  return {
    count: entries.length,
    ttftP50Ms: ttft.p50,
    ttftP95Ms: ttft.p95,
    ttftAvgMs: ttft.avg,
    totalP50Ms: total.p50,
    totalP95Ms: total.p95,
    totalAvgMs: total.avg,
    avgAcquireMs: acquireSeries.avg,
    avgWarmAcquireMs,
    avgStandbyAcquireMs,
    avgHotAcquireMs,
    avgColdAcquireMs,
    prewarmHitRatePct,
    warmHitRatePct,
    fastPathRatePct,
    promptTokenSavedPct,
    avgTurnPromptSavedPct,
    sseBandwidthSavedPct,
    sseCompressionRatio,
    ttft,
    total,
    acquire: {
      count: acquireSeries.count,
      avg: acquireSeries.avg,
      p50: acquireSeries.p50,
      p95: acquireSeries.p95,
      warmAvg: avgWarmAcquireMs,
      standbyAvg: avgStandbyAcquireMs,
      hotAvg: avgHotAcquireMs,
      coldAvg: avgColdAcquireMs,
    },
    hits: {
      warm: warmHits,
      standby: standbyHits,
      cold: coldHits,
      unknown: unknownHits,
      total: knownHitTotal,
      prewarmHitRatePct,
      warmHitRatePct,
    },
    fastPath: {
      used: fastPathUsedCount,
      total: entries.length,
      ratePct: fastPathRatePct,
    },
    promptTokens: {
      estimatedTotal: Math.round(promptEstimatedTotal),
      legacyTotal: Math.round(promptLegacyTotal),
      snapshotTotal: Math.round(snapshotTokensTotal),
      savedTotal: Math.round(promptSavedTotal),
      savedPct: promptTokenSavedPct,
      avgTurnSavedPct: avgTurnPromptSavedPct,
      avgEstimatedPerTurn: promptEstimatedCount > 0 ? roundMetric(promptEstimatedTotal / promptEstimatedCount) : 0,
      avgLegacyPerTurn: promptLegacyCount > 0 ? roundMetric(promptLegacyTotal / promptLegacyCount) : 0,
      avgSnapshotPerTurn: snapshotTokensCount > 0 ? roundMetric(snapshotTokensTotal / snapshotTokensCount) : 0,
    },
    sseBandwidth: {
      deltaBytesTotal: Math.round(sseDeltaBytesTotal),
      equivalentFullBytesTotal: Math.round(sseEquivalentFullBytesTotal),
      savedBytesTotal: Math.round(sseSavedBytesTotal),
      savedPct: sseBandwidthSavedPct,
      compressionRatio: sseCompressionRatio,
    },
  };
}

export class PerfMetricsCollector {
  constructor({
    capacity = DEFAULT_METRICS_CAPACITY,
    recentLimit = DEFAULT_RECENT_TURNS_LIMIT,
    nowFn = () => Date.now(),
  } = {}) {
    const cap = Math.floor(Number(capacity));
    this.capacity = Number.isFinite(cap) && cap > 0 ? cap : DEFAULT_METRICS_CAPACITY;

    const rec = Math.floor(Number(recentLimit));
    this.recentLimit = Number.isFinite(rec) && rec > 0 ? rec : DEFAULT_RECENT_TURNS_LIMIT;

    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();
    this._buffer = new Array(this.capacity);
    this._head = 0; // next write slot
    this._count = 0; // current occupied slots (<= capacity)
    this._totalRecorded = 0;
  }

  /**
   * Record one completed turn telemetry entry into the fixed-capacity ring buffer.
   */
  recordTurn(entry = {}) {
    const tsRaw = Number(entry?.timestamp);
    const timestamp = Number.isFinite(tsRaw) && tsRaw > 0 ? tsRaw : this._now();

    const normalized = {
      seq: ++this._totalRecorded,
      timestamp,
      provider: normalizeLabel(entry?.provider, "unknown"),
      model: normalizeLabel(entry?.model, "unknown"),
      role: normalizeLabel(entry?.role, "unknown"),
      tier: normalizeLabel(entry?.tier, "default"),
      fastPathUsed: Boolean(entry?.fastPathUsed),
      hitType: normalizeHitType(entry?.hitType),
      acquireMs: toOptionalNonNegNumber(entry?.acquireMs),
      ttftMs: toOptionalNonNegNumber(entry?.ttftMs),
      totalMs: toOptionalNonNegNumber(entry?.totalMs),
      promptEstimatedTokens: toOptionalNonNegNumber(entry?.promptEstimatedTokens),
      promptLegacyTokens: toOptionalNonNegNumber(entry?.promptLegacyTokens),
      snapshotTokens: toOptionalNonNegNumber(entry?.snapshotTokens),
      sseDeltaBytes: toOptionalNonNegNumber(entry?.sseDeltaBytes),
      sseEquivalentFullBytes: toOptionalNonNegNumber(entry?.sseEquivalentFullBytes),
      ...(entry?.chatId ? { chatId: String(entry.chatId).trim() } : {}),
      ...(entry?.memberId ? { memberId: String(entry.memberId).trim() } : {}),
      ...(entry?.turnId ? { turnId: String(entry.turnId).trim() } : {}),
    };

    this._buffer[this._head] = normalized;
    this._head = (this._head + 1) % this.capacity;
    if (this._count < this.capacity) {
      this._count++;
    }

    return { ...normalized };
  }

  /**
   * Return buffered entries in chronological order (oldest -> newest).
   */
  _snapshotChronological() {
    if (this._count === 0) return [];
    const result = new Array(this._count);
    const start = this._count < this.capacity ? 0 : this._head;
    for (let i = 0; i < this._count; i++) {
      result[i] = this._buffer[(start + i) % this.capacity];
    }
    return result;
  }

  /**
   * Compute aggregated performance summary, optionally constrained to the last `windowMs`.
   */
  getSummary({ windowMs } = {}) {
    const now = this._now();
    const all = this._snapshotChronological();

    const winMsRaw = Number(windowMs);
    const effectiveWindowMs = Number.isFinite(winMsRaw) && winMsRaw > 0 ? winMsRaw : null;

    const filtered =
      effectiveWindowMs === null
        ? all
        : all.filter((entry) => entry && now - entry.timestamp <= effectiveWindowMs);

    const overall = aggregateEntries(filtered);

    const providerBuckets = new Map();
    const tierBuckets = new Map();
    for (let i = 0; i < filtered.length; i++) {
      const entry = filtered[i];
      let pList = providerBuckets.get(entry.provider);
      if (!pList) {
        pList = [];
        providerBuckets.set(entry.provider, pList);
      }
      pList.push(entry);

      let tList = tierBuckets.get(entry.tier);
      if (!tList) {
        tList = [];
        tierBuckets.set(entry.tier, tList);
      }
      tList.push(entry);
    }

    const byProvider = {};
    for (const [provider, list] of providerBuckets.entries()) {
      byProvider[provider] = aggregateEntries(list);
    }

    const byTier = {};
    for (const [tier, list] of tierBuckets.entries()) {
      byTier[tier] = aggregateEntries(list);
    }

    const recentTurns = filtered.slice(-this.recentLimit).map((item) => ({ ...item }));

    return {
      capacity: this.capacity,
      bufferSize: this._count,
      totalRecorded: this._totalRecorded,
      sampleCount: filtered.length,
      windowMs: effectiveWindowMs,
      generatedAt: now,
      ...overall,
      byProvider,
      byTier,
      recentTurns,
    };
  }

  reset() {
    this._buffer = new Array(this.capacity);
    this._head = 0;
    this._count = 0;
    this._totalRecorded = 0;
  }
}
