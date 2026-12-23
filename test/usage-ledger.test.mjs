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
  createUsageLedger,
  estimateTokenCost,
  getModelDisplayName,
  normalizeModelId,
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
