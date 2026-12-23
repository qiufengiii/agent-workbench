import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_USD_TO_CNY,
  PUBLIC_MODEL_PRICING,
  computeRecacheCostUsd,
  createPricingCatalog,
  createTurnUsageDeltaTracker,
  createUsageLedger,
  estimateTokenCost,
  getModelDisplayName,
  normalizeModelId,
  repairCumulativeLedgerEntries,
  resolveLedgerTurnMetrics,
  resolveModelPricing,
} from "../src/usage/index.mjs";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeTempDir(prefix = "workbench-usage-ledger-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("pricing-catalog normalizes public model IDs, resolves display names, and prices 5 token kinds in USD/CNY", () => {
  const ids = new Set(PUBLIC_MODEL_PRICING.map((m) => m.id));
  for (const required of [
    "claude-sonnet-4-5",
    "claude-opus-4-1",
    "gpt-5",
    "gpt-5-codex",
    "o3",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "deepseek-chat",
    "deepseek-reasoner",
  ]) {
    assert.ok(ids.has(required), `missing public model ${required}`);
  }

  assert.equal(normalizeModelId("anthropic/claude-sonnet-4-5-20250929"), "claude-sonnet-4-5");
  assert.equal(normalizeModelId("us.anthropic.claude-sonnet-4.5-20250929-v1"), "claude-sonnet-4-5");
  assert.equal(normalizeModelId("vertex/claude-opus-4-1@20250805[1m]"), "claude-opus-4-1");
  assert.equal(normalizeModelId("openai/gpt-5-codex-2025-09-15"), "gpt-5-codex");
  assert.equal(normalizeModelId("google/gemini-2.5-pro-preview-06-05"), "gemini-2.5-pro");
  assert.equal(normalizeModelId("sonnet"), "claude-sonnet-4-5");
  assert.equal(normalizeModelId("deepseek-r1"), "deepseek-reasoner");

  assert.equal(getModelDisplayName("claude-sonnet-4-5-20250929"), "Claude Sonnet 4.5");
  assert.equal(getModelDisplayName("gpt-5-codex"), "GPT-5 Codex");
  assert.equal(getModelDisplayName("o3"), "o3");
  assert.equal(getModelDisplayName("gemini-2.5-flash"), "Gemini 2.5 Flash");

  const cost = estimateTokenCost(
    {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      reasoningTokens: 100_000,
      cacheWriteTokens: 200_000,
      cacheReadTokens: 1_000_000,
    },
    "claude-sonnet-4-5-20250929",
    { recached: true, usdToCny: 7.5 },
  );
  assert.equal(cost.priced, true);
  assert.equal(cost.model, "claude-sonnet-4-5");
  assert.equal(cost.breakdownUsd.input, 3.0);
  assert.equal(cost.breakdownUsd.output, 1.5);
  assert.equal(cost.breakdownUsd.reasoning, 1.5);
  assert.equal(cost.breakdownUsd.cacheWrite, 0.75);
  assert.equal(cost.breakdownUsd.cacheRead, 0.3);
  assert.equal(cost.totalUsd, 7.05);
  assert.equal(cost.totalCny, 7.05 * 7.5);
  // Recache penalty = 200k * (3.75 - 0.30) / 1M = 0.69
  assert.equal(cost.recacheCostUsd, 0.69);
  assert.equal(cost.cacheSavingsUsd, 2.7);

  // Recached=false yields zero recacheCostUsd; input-only recache fallback works
  assert.equal(computeRecacheCostUsd({ recached: false, cacheWriteTokens: 500_000, rates: cost.rates }), 0);
  const inputFallback = computeRecacheCostUsd({ recached: true, cacheWriteTokens: 0, inputTokens: 1_000_000, rates: cost.rates });
  assert.equal(inputFallback, 2.7);

  // Unknown model stays safe and unpriced
  const unknown = resolveModelPricing("acme-unknown-model");
  assert.equal(unknown.priced, false);
  assert.equal(unknown.inputPer1M, 0);

  // Custom pricing catalog overrides partial and new models
  const catalog = createPricingCatalog({
    usdToCny: DEFAULT_USD_TO_CNY,
    overrides: {
      "claude-sonnet-4-5": { inputPer1M: 2.0 },
      "custom-fast-v1": { displayName: "Custom Fast", provider: "custom", inputPer1M: 0.5, outputPer1M: 1.5 },
    },
  });
  const overridden = catalog.estimateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, "claude-sonnet-4-5");
  assert.equal(overridden.breakdownUsd.input, 2.0);
  assert.equal(overridden.breakdownUsd.output, 15.0);
  const custom = catalog.estimateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, "custom-fast-v1");
  assert.equal(custom.priced, true);
  assert.equal(custom.totalUsd, 2.0);
  assert.equal(custom.displayName, "Custom Fast");
});

test("usage-ledger persists atomically, deduplicates eventKey, recovers malformed lines, and prunes >31d entries", () => {
  const dir = makeTempDir();
  const baseNow = Date.parse("2026-12-23T12:00:00.000Z");
  let clock = baseNow;

  try {
    const ledger = createUsageLedger({ dataDir: dir, nowFn: () => clock });
    const filePath = ledger.getFilePath();
    assert.equal(filePath, path.join(dir, "state", "usage-ledger.jsonl"));

    const r1 = ledger.recordTurnUsage({
      eventKey: "evt-1",
      ts: baseNow - HOUR_MS,
      chatId: "chat-1",
      chatTitle: "Refactor Usage",
      projectId: "proj-a",
      memberId: "m-mod",
      memberLabel: "Moderator",
      role: "moderator",
      provider: "claude",
      model: "claude-sonnet-4-5-20250929",
      turnId: "t1",
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 100,
      cacheWriteTokens: 500,
      cacheReadTokens: 4000,
      contextTokens: 5700,
      contextWindowMax: 200_000,
      compacted: false,
      recached: false,
      durationMs: 1200,
    });
    assert.equal(r1.recorded, true);
    assert.equal(r1.duplicate, false);

    // Duplicate eventKey must be ignored idempotently
    const rDup = ledger.recordTurnUsage({
      eventKey: "evt-1",
      ts: baseNow,
      chatId: "chat-1",
      inputTokens: 999_999,
      outputTokens: 999_999,
    });
    assert.equal(rDup.recorded, false);
    assert.equal(rDup.duplicate, true);
    assert.equal(ledger.count(), 1);

    // Expired >31d record must be rejected
    const rOld = ledger.recordTurnUsage({
      eventKey: "evt-expired",
      ts: baseNow - 32 * DAY_MS,
      chatId: "chat-old",
      inputTokens: 500,
    });
    assert.equal(rOld.recorded, false);
    assert.equal(rOld.expired, true);
    assert.equal(ledger.count(), 1);

    // Append a malformed trailing line and an expired JSON line directly on disk
    fs.appendFileSync(
      filePath,
      `${JSON.stringify({ eventKey: "disk-old", ts: baseNow - 35 * DAY_MS, chatId: "chat-z", inputTokens: 10 })}\n{broken-json`,
      "utf8",
    );

    // Reload should recover cleanly, drop malformed & >31d lines, and rewrite file
    const reloaded = createUsageLedger({ dataDir: dir, nowFn: () => clock });
    assert.equal(reloaded.count(), 1);
    const cleanedLines = fs.readFileSync(filePath, "utf8").trim().split("\n");
    assert.equal(cleanedLines.length, 1);

    // Advance clock by 32 days and prune
    clock = baseNow + 32 * DAY_MS;
    assert.equal(reloaded.prune(), 1);
    assert.equal(reloaded.count(), 0);
    assert.equal(fs.readFileSync(filePath, "utf8"), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("usage-ledger querySummary and queryChatDetail aggregate series, filters, heatmap, ownVsWorkers, and contextPct", () => {
  const dir = makeTempDir();
  const now = Date.parse("2026-12-23T12:00:00.000Z");

  try {
    const ledger = createUsageLedger({ dataDir: dir, nowFn: () => now });
    ledger.recordTurnUsage({
      eventKey: "e1",
      ts: now - 2 * HOUR_MS,
      chatId: "chat-alpha",
      chatTitle: "Alpha Feature",
      projectId: "proj-alpha",
      memberId: "mod-1",
      memberLabel: "Main",
      role: "moderator",
      provider: "claude",
      model: "claude-sonnet-4-5-20250929",
      turnId: "t1",
      inputTokens: 10_000,
      outputTokens: 2_000,
      reasoningTokens: 1_000,
      cacheWriteTokens: 5_000,
      cacheReadTokens: 80_000,
      contextTokens: 97_000,
      contextWindowMax: 200_000,
      recached: true,
    });
    ledger.recordTurnUsage({
      eventKey: "e2",
      ts: now, // boundary: must land inside final bucket
      chatId: "chat-alpha",
      chatTitle: "Alpha Feature v2",
      projectId: "proj-alpha",
      memberId: "dev-1",
      memberLabel: "Backend Dev",
      role: "dev",
      provider: "codex",
      model: "gpt-5-codex",
      turnId: "t2",
      inputTokens: 20_000,
      outputTokens: 3_000,
      reasoningTokens: 2_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 10_000,
      contextTokens: 300_000,
      contextWindowMax: 272_000,
      compacted: true,
    });
    ledger.recordTurnUsage({
      eventKey: "e3",
      ts: now - 3 * DAY_MS,
      chatId: "chat-beta",
      chatTitle: "Beta Audit",
      projectId: "proj-beta",
      memberId: "qa-1",
      memberLabel: "QA",
      role: "qa",
      provider: "agy",
      model: "gemini-2.5-pro",
      turnId: "t1",
      inputTokens: 5_000,
      outputTokens: 1_000,
      reasoningTokens: 500,
      cacheWriteTokens: 0,
      cacheReadTokens: 20_000,
      contextTokens: 26_000,
      contextWindowMax: 1_000_000,
    });

    // 24h non_cache_read summary
    const s24 = ledger.querySummary({ range: "24h", bucket: "1h", kinds: "non_cache_read", nowMs: now });
    assert.equal(s24.ok, true);
    assert.equal(s24.range, "24h");
    assert.equal(s24.bucket, "1h");
    assert.equal(s24.totals.turns, 2);
    assert.equal(s24.totals.chats, 1);
    assert.equal(s24.totals.inputTokens, 30_000);
    assert.equal(s24.totals.outputTokens, 5_000);
    assert.equal(s24.totals.reasoningTokens, 3_000);
    assert.equal(s24.totals.cacheWriteTokens, 5_000);
    assert.equal(s24.totals.cacheReadTokens, 90_000);
    assert.equal(s24.totals.effectiveTokens, 43_000);
    assert.equal(s24.totals.totalTokens, 133_000);
    assert.ok(s24.totals.recacheCostUsd > 0);
    assert.ok(s24.totals.estimatedCostCny > s24.totals.estimatedCostUsd);
    assert.equal(s24.totals.cacheHitRate, Math.round((90_000 / 125_000) * 10000) / 10000);

    // Final bucket must capture e2 at ts === now
    const seriesTotal = s24.series.reduce((sum, b) => sum + b.total, 0);
    assert.equal(seriesTotal, 43_000);
    assert.equal(s24.series[s24.series.length - 1].total, 25_000);
    assert.equal(s24.series[s24.series.length - 1].byModel["gpt-5-codex"], 25_000);

    // kinds=all includes cacheRead in series and heatmap
    const sAll = ledger.querySummary({ range: "24h", bucket: "30m", kinds: "all", nowMs: now });
    assert.equal(sAll.series.reduce((sum, b) => sum + b.total, 0), 133_000);
    assert.equal(sAll.heatmap.hours.length, 24);
    assert.equal(sAll.heatmap.cells.length, sAll.heatmap.days.length * 24);
    assert.ok(sAll.heatmap.maxTokens > 0);

    // CSV kinds filtering
    const sCsv = ledger.querySummary({ range: "24h", bucket: "15m", kinds: "input,reasoning", nowMs: now });
    assert.equal(sCsv.series.reduce((sum, b) => sum + b.total, 0), 33_000);

    // 7d summary with provider/model filter keeps unfiltered availableFilters
    const sFiltered = ledger.querySummary({
      range: "7d",
      bucket: "1d",
      model: "claude-sonnet-4-5-20250929",
      nowMs: now,
    });
    assert.equal(sFiltered.totals.turns, 1);
    assert.deepEqual(sFiltered.availableFilters.providers, ["agy", "claude", "codex"]);
    assert.deepEqual(sFiltered.availableFilters.projects, ["proj-alpha", "proj-beta"]);
    assert.ok(sFiltered.availableFilters.models.includes("gemini-2.5-pro"));

    // Provider and topChats checks
    const s7 = ledger.querySummary({ range: "7d", nowMs: now });
    assert.equal(s7.byProvider.length, 3);
    assert.equal(s7.byProvider[0].provider, "claude");
    assert.equal(s7.byProvider[0].topModels[0].model, "claude-sonnet-4-5");
    assert.equal(s7.topChats[0].chatId, "chat-alpha");
    assert.equal(s7.topChats[0].title, "Alpha Feature v2");
    assert.equal(s7.topChats[0].ownTokens, 98_000);
    assert.equal(s7.topChats[0].workerTokens, 35_000);

    // queryChatDetail
    const detail = ledger.queryChatDetail("chat-alpha");
    assert.equal(detail.ok, true);
    assert.equal(detail.title, "Alpha Feature v2");
    assert.equal(detail.ownVsWorkers.ownTokens, 98_000);
    assert.equal(detail.ownVsWorkers.workerTokens, 35_000);
    assert.equal(detail.ownVsWorkers.members.length, 2);
    assert.equal(detail.turns.length, 2);
    assert.equal(detail.turns[0].newTokens, 18_000);
    assert.equal(detail.turns[0].workerTokens, 0);
    assert.equal(detail.turns[0].contextPct, 48.5);
    assert.equal(detail.turns[0].recached, true);
    assert.equal(detail.turns[1].newTokens, 25_000);
    assert.equal(detail.turns[1].workerTokens, 35_000);
    assert.equal(detail.turns[1].contextPct, 100);
    assert.equal(detail.turns[1].compacted, true);

    const missing = ledger.queryChatDetail("does-not-exist");
    assert.equal(missing.ok, true);
    assert.equal(missing.turns.length, 0);
    assert.equal(missing.totals.totalTokens, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pricing-catalog applies public model-family fallback prices while keeping unknown models unpriced", () => {
  const g4 = resolveModelPricing("gemini-4-pro");
  assert.equal(g4.priced, true);
  assert.equal(g4.fallbackPriced, true);
  assert.equal(g4.id, "gemini-4-pro");
  assert.equal(g4.displayName, "Gemini 4 Pro");
  assert.equal(g4.inputPer1M, 1.25);
  assert.equal(g4.outputPer1M, 10.0);
  assert.equal(g4.reasoningPer1M, 10.0);
  assert.equal(g4.cacheWritePer1M, 1.25);
  assert.equal(g4.cacheReadPer1M, 0.3125);

  const g3Flash = resolveModelPricing("google/gemini-3-flash-preview");
  assert.equal(g3Flash.priced, true);
  assert.equal(g3Flash.fallbackPriced, true);
  assert.equal(g3Flash.inputPer1M, 0.3);
  assert.equal(g3Flash.outputPer1M, 2.5);

  const g3Lite = resolveModelPricing("gemini-3-flash-lite");
  assert.equal(g3Lite.priced, true);
  assert.equal(g3Lite.fallbackPriced, true);
  assert.equal(g3Lite.inputPer1M, 0.1);

  const opus5 = resolveModelPricing("claude-opus-5");
  assert.equal(opus5.priced, true);
  assert.equal(opus5.fallbackPriced, true);
  assert.equal(opus5.inputPer1M, 15.0);
  assert.equal(opus5.outputPer1M, 75.0);

  const haiku5 = resolveModelPricing("claude-haiku-5");
  assert.equal(haiku5.priced, true);
  assert.equal(haiku5.fallbackPriced, true);
  assert.equal(haiku5.inputPer1M, 1.0);

  const sonnet5 = resolveModelPricing("claude-sonnet-5");
  assert.equal(sonnet5.priced, true);
  assert.equal(sonnet5.fallbackPriced, true);
  assert.equal(sonnet5.inputPer1M, 3.0);

  const gpt6Mini = resolveModelPricing("gpt-6-mini");
  assert.equal(gpt6Mini.priced, true);
  assert.equal(gpt6Mini.fallbackPriced, true);
  assert.equal(gpt6Mini.inputPer1M, 0.25);
  assert.equal(gpt6Mini.outputPer1M, 2.0);

  const gpt6Nano = resolveModelPricing("gpt-6-nano");
  assert.equal(gpt6Nano.priced, true);
  assert.equal(gpt6Nano.fallbackPriced, true);
  assert.equal(gpt6Nano.inputPer1M, 0.05);

  const o1 = resolveModelPricing("o1");
  assert.equal(o1.priced, true);
  assert.equal(o1.fallbackPriced, true);
  assert.equal(o1.inputPer1M, 1.25);

  const dsR1 = resolveModelPricing("deepseek-r1-0528");
  assert.equal(dsR1.priced, true);
  assert.equal(dsR1.fallbackPriced, true);
  assert.equal(dsR1.inputPer1M, 0.55);

  const dsV4 = resolveModelPricing("deepseek-v4");
  assert.equal(dsV4.priced, true);
  assert.equal(dsV4.fallbackPriced, true);
  assert.equal(dsV4.inputPer1M, 0.27);

  for (const rawUnknown of ["acme-unknown-model", "unknown", ""]) {
    const res = resolveModelPricing(rawUnknown);
    assert.equal(res.priced, false);
    assert.equal(res.fallbackPriced, undefined);
    assert.equal(res.inputPer1M, 0);
    assert.equal(res.outputPer1M, 0);
    assert.equal(res.cacheReadPer1M, 0);
  }
});

test("usage-turn-delta handles step preference, cumulative diffs, cold-snapshot skip, and 5m TTL recache detection", () => {
  const tracker = createTurnUsageDeltaTracker();
  const t0 = Date.parse("2026-12-23T10:00:00.000Z");

  // 1. Cold huge cumulative snapshot with no stepUsage -> skip and record watermark
  const cold = resolveLedgerTurnMetrics(tracker, {
    chatId: "c1",
    memberId: "m1",
    conversationId: "conv-a",
    ts: t0,
    usage: { resultIsCumulative: true, inputTokens: 600_000, outputTokens: 40_000, cacheReadTokens: 12_000_000, contextTokens: 120_000 },
  });
  assert.equal(cold.skip, true);
  assert.equal(cold.reason, "cold_cumulative_snapshot");

  // 2. Subsequent cumulative 0-step snapshot -> exact non-negative delta
  const d1 = resolveLedgerTurnMetrics(tracker, {
    chatId: "c1",
    memberId: "m1",
    conversationId: "conv-a",
    ts: t0 + 60_000,
    usage: { resultIsCumulative: true, inputTokens: 610_000, outputTokens: 41_500, cacheReadTokens: 12_150_000, contextTokens: 130_000 },
  });
  assert.equal(d1.skip, false);
  assert.equal(d1.source, "delta");
  assert.equal(d1.inputTokens, 10_000);
  assert.equal(d1.outputTokens, 1_500);
  assert.equal(d1.cacheReadTokens, 150_000);
  assert.equal(d1.recached, false);

  // 3. Cumulative snapshot with stepUsage uses stepUsage directly and updates watermark for next 0-step diff
  const s1 = resolveLedgerTurnMetrics(tracker, {
    chatId: "c1",
    memberId: "m1",
    conversationId: "conv-a",
    ts: t0 + 120_000,
    usage: {
      resultIsCumulative: true,
      inputTokens: 625_000,
      outputTokens: 43_000,
      cacheReadTokens: 12_300_000,
      contextTokens: 140_000,
      stepUsage: { inputTokens: 14_000, outputTokens: 1_200, reasoningTokens: 300, cacheWriteTokens: 0, cacheReadTokens: 120_000 },
    },
  });
  assert.equal(s1.source, "step");
  assert.equal(s1.inputTokens, 14_000);
  assert.equal(s1.reasoningTokens, 300);
  assert.equal(s1.recached, false);

  // 4. Duplicate cumulative snapshot -> zero delta skipped
  const dup = resolveLedgerTurnMetrics(tracker, {
    chatId: "c1",
    memberId: "m1",
    conversationId: "conv-a",
    ts: t0 + 130_000,
    usage: { resultIsCumulative: true, inputTokens: 625_000, outputTokens: 43_000, cacheReadTokens: 12_300_000 },
  });
  assert.equal(dup.skip, true);
  assert.equal(dup.reason, "zero_cumulative_delta");

  // 5. After 5m TTL gap with prev context >= 10k, uncached input >= 5k and hit rate < 0.75 -> recached: true
  const expired = resolveLedgerTurnMetrics(tracker, {
    chatId: "c1",
    memberId: "m1",
    conversationId: "conv-a",
    ts: t0 + 120_000 + 5 * 60_000,
    usage: { inputTokens: 40_000, outputTokens: 1_000, cacheReadTokens: 60_000, contextTokens: 100_000 },
  });
  assert.equal(expired.source, "raw");
  assert.equal(expired.recached, true);

  // 6. High hit rate (>= 0.75) after 5m gap stays recached: false
  const stillWarm = resolveLedgerTurnMetrics(tracker, {
    chatId: "c1",
    memberId: "m1",
    conversationId: "conv-a",
    ts: t0 + 120_000 + 12 * 60_000,
    usage: { inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 90_000, contextTokens: 100_000 },
  });
  assert.equal(stillWarm.recached, false);

  // 7. Explicit recached, compacted, and cacheWriteTokens > 0 each force recached: true
  assert.equal(resolveLedgerTurnMetrics(tracker, { chatId: "c2", memberId: "m1", usage: { inputTokens: 100 }, recached: true }).recached, true);
  assert.equal(resolveLedgerTurnMetrics(tracker, { chatId: "c3", memberId: "m1", usage: { inputTokens: 100 }, compacted: true }).recached, true);
  assert.equal(resolveLedgerTurnMetrics(tracker, { chatId: "c4", memberId: "m1", usage: { inputTokens: 100, cacheWriteTokens: 50 } }).recached, true);
});

test("repairCumulativeLedgerEntries converts monotonic cumulative snapshots to deltas and skips cold snapshots", () => {
  const input = [
    { eventKey: "n1", ts: 1000, chatId: "c1", memberId: "m1", provider: "claude", inputTokens: 1_200, outputTokens: 300, cacheReadTokens: 20_000, cacheWriteTokens: 0, reasoningTokens: 0 },
    { eventKey: "cold", ts: 2000, chatId: "c1", memberId: "m1", provider: "agy", inputTokens: 340_000, outputTokens: 60_000, reasoningTokens: 30_000, cacheWriteTokens: 0, cacheReadTokens: 13_000_000 },
    { eventKey: "cum2", ts: 3000, chatId: "c1", memberId: "m1", provider: "agy", inputTokens: 352_000, outputTokens: 62_000, reasoningTokens: 31_000, cacheWriteTokens: 0, cacheReadTokens: 13_280_000 },
    { eventKey: "dup", ts: 3500, chatId: "c1", memberId: "m1", provider: "agy", inputTokens: 352_000, outputTokens: 62_000, reasoningTokens: 31_000, cacheWriteTokens: 0, cacheReadTokens: 13_280_000 },
    { eventKey: "reset", ts: 4000, chatId: "c1", memberId: "m1", provider: "agy", inputTokens: 4_000, outputTokens: 800, reasoningTokens: 200, cacheWriteTokens: 0, cacheReadTokens: 12_000 },
    // Chain starting below threshold then crossing > 1M
    { eventKey: "m1", ts: 5000, chatId: "c2", memberId: "m2", provider: "agy", inputTokens: 100_000, outputTokens: 2_000, cacheReadTokens: 400_000, cacheWriteTokens: 0, reasoningTokens: 0 },
    { eventKey: "m2", ts: 6000, chatId: "c2", memberId: "m2", provider: "agy", inputTokens: 140_000, outputTokens: 3_500, cacheReadTokens: 1_200_000, cacheWriteTokens: 0, reasoningTokens: 0 },
  ];
  const snapshot = JSON.stringify(input);
  const { entries, repairedCount, skippedCount } = repairCumulativeLedgerEntries(input);

  assert.equal(JSON.stringify(input), snapshot, "input entries must not be mutated");
  assert.equal(skippedCount, 2);
  assert.equal(repairedCount, 2);
  assert.deepEqual(entries.map((e) => e.eventKey), ["n1", "cum2", "reset", "m1", "m2"]);

  const cum2 = entries.find((e) => e.eventKey === "cum2");
  assert.equal(cum2.inputTokens, 12_000);
  assert.equal(cum2.outputTokens, 2_000);
  assert.equal(cum2.reasoningTokens, 1_000);
  assert.equal(cum2.cacheReadTokens, 280_000);

  const m2 = entries.find((e) => e.eventKey === "m2");
  assert.equal(m2.inputTokens, 40_000);
  assert.equal(m2.outputTokens, 1_500);
  assert.equal(m2.cacheReadTokens, 800_000);
});

test("cumulative watermark survives interleaved small aborted turns without leaking inflated deltas", () => {
  // 1. Offline repair: A (cold cumulative) -> B (small aborted turn) -> C (larger cumulative)
  const snapA = { eventKey: "A", ts: 1000, chatId: "c1", memberId: "m1", provider: "agy", inputTokens: 1_200_000, outputTokens: 100_000, reasoningTokens: 40_000, cacheWriteTokens: 0, cacheReadTokens: 80_000_000 };
  const turnB = { eventKey: "B", ts: 2000, chatId: "c1", memberId: "m1", provider: "agy", inputTokens: 2_000, outputTokens: 500, reasoningTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 12_000 };
  const snapC = { eventKey: "C", ts: 3000, chatId: "c1", memberId: "m1", provider: "agy", inputTokens: 1_215_000, outputTokens: 102_000, reasoningTokens: 40_800, cacheWriteTokens: 0, cacheReadTokens: 80_300_000 };

  const { entries, repairedCount, skippedCount } = repairCumulativeLedgerEntries([snapA, turnB, snapC]);
  assert.equal(skippedCount, 1);
  assert.equal(repairedCount, 1);
  assert.deepEqual(entries.map((e) => e.eventKey), ["B", "C"]);
  assert.equal(entries[0].inputTokens, 2_000);
  assert.equal(entries[0].outputTokens, 500);
  assert.equal(entries[0].cacheReadTokens, 12_000);
  assert.equal(entries[1].inputTokens, 13_000); // 1_215_000 - (1_200_000 + 2_000)
  assert.equal(entries[1].outputTokens, 1_500); // 102_000 - (100_000 + 500)
  assert.equal(entries[1].reasoningTokens, 700); // 40_800 - (40_000 + 100)
  assert.equal(entries[1].cacheReadTokens, 288_000); // 80_300_000 - (80_000_000 + 12_000)
  assert.ok(entries.every((e) => e.cacheReadTokens < 5_000_000));

  // 2. Runtime tracker: cumulative A -> non-cumulative B -> 0-step cumulative C
  const tracker = createTurnUsageDeltaTracker();
  const t0 = Date.parse("2026-12-23T11:00:00.000Z");
  const rA = resolveLedgerTurnMetrics(tracker, { chatId: "c1", memberId: "m1", conversationId: "conv-1", ts: t0, usage: { ...snapA, resultIsCumulative: true } });
  assert.equal(rA.skip, true);
  const rB = resolveLedgerTurnMetrics(tracker, { chatId: "c1", memberId: "m1", conversationId: "conv-1", ts: t0 + 10_000, usage: { ...turnB, resultIsCumulative: false } });
  assert.equal(rB.source, "raw");
  assert.equal(rB.inputTokens, 2_000);
  const rC = resolveLedgerTurnMetrics(tracker, { chatId: "c1", memberId: "m1", conversationId: "conv-1", ts: t0 + 20_000, usage: { ...snapC, resultIsCumulative: true } });
  assert.equal(rC.skip, false);
  assert.equal(rC.source, "delta");
  assert.equal(rC.inputTokens, 13_000);
  assert.equal(rC.outputTokens, 1_500);
  assert.equal(rC.reasoningTokens, 700);
  assert.equal(rC.cacheReadTokens, 288_000);
});
