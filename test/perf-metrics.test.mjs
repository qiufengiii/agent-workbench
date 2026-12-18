import test from "node:test";
import assert from "node:assert/strict";

import {
  PerfMetricsCollector,
  computePercentile,
} from "../src/transport/perf-metrics.mjs";

test("computePercentile and TTFT P50/P95 summary match exact R-7 linear interpolation", () => {
  assert.equal(computePercentile([], 50), 0);
  assert.equal(computePercentile([42], 95), 42);
  assert.equal(computePercentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50), 55);
  assert.equal(computePercentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95), 95.5);

  const collector = new PerfMetricsCollector();
  // Insert 100 turns with ttftMs = 10, 20, ..., 1000 in shuffled order
  const values = Array.from({ length: 100 }, (_, i) => (i + 1) * 10);
  for (let i = values.length - 1; i > 0; i--) {
    const j = (i * 37) % (i + 1);
    [values[i], values[j]] = [values[j], values[i]];
  }
  for (const ttftMs of values) {
    collector.recordTurn({
      provider: "agy",
      model: "gemini-pro",
      role: "dev",
      tier: "T1",
      hitType: "warm",
      acquireMs: 5,
      ttftMs,
      totalMs: ttftMs + 200,
    });
  }

  const summary = collector.getSummary();
  assert.equal(summary.sampleCount, 100);
  // For 10, 20, ..., 1000 (n=100):
  // P50 pos = 0.50 * 99 = 49.5 -> midpoint between 500 and 510 = 505
  // P95 pos = 0.95 * 99 = 94.05 -> 950 + 0.05 * 10 = 950.5
  assert.equal(summary.ttftP50Ms, 505);
  assert.equal(summary.ttftP95Ms, 950.5);
  assert.equal(summary.ttftAvgMs, 505);
  assert.equal(summary.ttft.min, 10);
  assert.equal(summary.ttft.max, 1000);
});

test("fixed-capacity ring buffer defaults to 200 turns, evicts oldest, and returns last 20 recentTurns", () => {
  const collector = new PerfMetricsCollector();
  assert.equal(collector.capacity, 200);

  for (let i = 1; i <= 250; i++) {
    collector.recordTurn({
      provider: i % 2 === 0 ? "claude" : "agy",
      model: "test-model",
      role: "dev",
      tier: "T1",
      hitType: "warm",
      ttftMs: i * 10,
      turnId: `turn_${i}`,
    });
  }

  const summary = collector.getSummary();
  assert.equal(summary.capacity, 200);
  assert.equal(summary.bufferSize, 200);
  assert.equal(summary.totalRecorded, 250);
  assert.equal(summary.sampleCount, 200);
  // Evicted 1..50; retained 51..250 -> min ttft = 510, max ttft = 2500
  assert.equal(summary.ttft.min, 510);
  assert.equal(summary.ttft.max, 2500);

  // Recent 20 records must be turns 231..250 in chronological order
  assert.equal(summary.recentTurns.length, 20);
  assert.equal(summary.recentTurns[0].turnId, "turn_231");
  assert.equal(summary.recentTurns[19].turnId, "turn_250");
});

test("aggregates warm/standby/cold acquire latency, prewarm hit rate, token savings, SSE compression, and provider/tier groups", () => {
  const collector = new PerfMetricsCollector();

  collector.recordTurn({
    provider: "agy",
    model: "gemini-pro",
    role: "dev",
    tier: "T1",
    fastPathUsed: false,
    hitType: "warm",
    acquireMs: 4,
    ttftMs: 400,
    totalMs: 2000,
    promptEstimatedTokens: 2000,
    promptLegacyTokens: 10000,
    snapshotTokens: 600,
    sseDeltaBytes: 1500,
    sseEquivalentFullBytes: 60000,
  });
  collector.recordTurn({
    provider: "claude",
    model: "claude-sonnet-4-5",
    role: "dev",
    tier: "T2",
    fastPathUsed: false,
    hitType: "standby",
    acquireMs: 16,
    ttftMs: 600,
    totalMs: 3000,
    promptEstimatedTokens: 3000,
    promptLegacyTokens: 10000,
    snapshotTokens: 900,
    sseDeltaBytes: 2500,
    sseEquivalentFullBytes: 100000,
  });
  collector.recordTurn({
    provider: "codex",
    model: "gpt-5-codex",
    role: "qa",
    tier: "T0",
    fastPathUsed: true,
    hitType: "cold",
    acquireMs: 1200,
    ttftMs: 1800,
    totalMs: 4000,
    promptEstimatedTokens: 1000,
    promptLegacyTokens: 5000,
    snapshotTokens: 200,
    sseDeltaBytes: 1000,
    sseEquivalentFullBytes: 40000,
  });
  collector.recordTurn({
    provider: "agy",
    model: "gemini-flash",
    role: "moderator",
    tier: "T0",
    fastPathUsed: true,
    hitType: "warm",
    acquireMs: 6,
    ttftMs: 200,
    totalMs: 1000,
    promptEstimatedTokens: 500,
    promptLegacyTokens: 5000,
    snapshotTokens: 100,
    sseDeltaBytes: 500,
    sseEquivalentFullBytes: 20000,
  });

  const s = collector.getSummary();
  assert.equal(s.sampleCount, 4);

  // Acquire latency breakdown
  assert.equal(s.avgWarmAcquireMs, 5); // (4 + 6) / 2
  assert.equal(s.avgStandbyAcquireMs, 16);
  assert.equal(s.avgHotAcquireMs, 8.67); // (4 + 16 + 6) / 3 = 8.666...
  assert.equal(s.avgColdAcquireMs, 1200);

  // Prewarm hit rate = (2 warm + 1 standby) / 4 = 75%; warm-only = 50%
  assert.equal(s.prewarmHitRatePct, 75);
  assert.equal(s.warmHitRatePct, 50);
  assert.equal(s.hits.warm, 2);
  assert.equal(s.hits.standby, 1);
  assert.equal(s.hits.cold, 1);

  // Fast path rate = 2 / 4 = 50%
  assert.equal(s.fastPathRatePct, 50);

  // Prompt tokens: estimated = 6500, legacy = 30000 -> saved = 23500 -> 78.33%
  assert.equal(s.promptTokens.estimatedTotal, 6500);
  assert.equal(s.promptTokens.legacyTotal, 30000);
  assert.equal(s.promptTokens.snapshotTotal, 1800);
  assert.equal(s.promptTokens.savedTotal, 23500);
  assert.equal(s.promptTokenSavedPct, 78.33);
  // Per-turn mean: (80% + 70% + 80% + 90%) / 4 = 80%
  assert.equal(s.avgTurnPromptSavedPct, 80);

  // SSE bandwidth: delta = 5500, legacyEquiv = 220000 -> saved = 97.5%, ratio = 40x
  assert.equal(s.sseBandwidth.deltaBytesTotal, 5500);
  assert.equal(s.sseBandwidth.equivalentFullBytesTotal, 220000);
  assert.equal(s.sseBandwidthSavedPct, 97.5);
  assert.equal(s.sseCompressionRatio, 40);

  // Grouped by provider
  assert.deepEqual(Object.keys(s.byProvider).sort(), ["agy", "claude", "codex"]);
  assert.equal(s.byProvider.agy.count, 2);
  assert.equal(s.byProvider.agy.prewarmHitRatePct, 100);
  assert.equal(s.byProvider.agy.ttftAvgMs, 300);
  assert.equal(s.byProvider.codex.avgColdAcquireMs, 1200);

  // Grouped by tier
  assert.deepEqual(Object.keys(s.byTier).sort(), ["T0", "T1", "T2"]);
  assert.equal(s.byTier.T0.count, 2);
  assert.equal(s.byTier.T0.fastPathRatePct, 100);
  assert.equal(s.byTier.T2.promptTokenSavedPct, 70);
});

test("windowMs filters old samples, omitted fields do not distort averages, and reset clears state", () => {
  let fakeNow = 1_000_000;
  const collector = new PerfMetricsCollector({ nowFn: () => fakeNow });

  collector.recordTurn({
    provider: "agy",
    tier: "T1",
    hitType: "cold",
    ttftMs: 5000,
    timestamp: fakeNow - 120_000, // 2 min ago
  });
  collector.recordTurn({
    provider: "claude",
    tier: "T0",
    hitType: "warm",
    ttftMs: 200,
    acquireMs: 0, // explicit 0 must be counted
    timestamp: fakeNow - 30_000, // 30s ago
  });
  collector.recordTurn({
    provider: "claude",
    tier: "T0",
    hitType: "warm",
    // ttftMs omitted -> must NOT count as 0
    acquireMs: 10,
    timestamp: fakeNow - 5_000, // 5s ago
  });

  const windowed = collector.getSummary({ windowMs: 60_000 });
  assert.equal(windowed.sampleCount, 2);
  assert.equal(windowed.bufferSize, 3);
  assert.equal(windowed.ttft.count, 1);
  assert.equal(windowed.ttftP50Ms, 200);
  assert.equal(windowed.avgWarmAcquireMs, 5); // (0 + 10) / 2
  assert.deepEqual(Object.keys(windowed.byProvider), ["claude"]);

  // Reset clears everything cleanly without NaN
  collector.reset();
  const empty = collector.getSummary();
  assert.equal(empty.bufferSize, 0);
  assert.equal(empty.totalRecorded, 0);
  assert.equal(empty.sampleCount, 0);
  assert.equal(empty.ttftP50Ms, 0);
  assert.equal(empty.ttftP95Ms, 0);
  assert.equal(empty.prewarmHitRatePct, 0);
  assert.equal(empty.promptTokenSavedPct, 0);
  assert.equal(empty.sseBandwidthSavedPct, 0);
  assert.deepEqual(empty.byProvider, {});
  assert.deepEqual(empty.byTier, {});
  assert.deepEqual(empty.recentTurns, []);
});
