import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { countFileLines, DEFAULT_MAX_LINES } from "../scripts/check-file-size.mjs";
import { IncrementalStreamMarkdownRenderer } from "../src/ui/modules/stream-markdown-engine.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const EXPECTED_METRIC_KEYS = [
  "chatStoreColdLoad",
  "chatPayloadProjection",
  "sseDeltaBusSizeEstimate",
  "inboxAggregatorThroughput",
  "memoryHygieneBackupCache",
  "usageLedgerWrites",
  "checkpointCaptureSnapshot",
  "conversationSearch",
  "uiAssetBundler",
  "streamMarkdownEngine",
  "httpEndToEnd",
];

test("perf-benchmark.mjs --quick --json completes reliably and returns valid apples-to-apples schema", async () => {
  const scriptPath = path.join(ROOT_DIR, "scripts/perf-benchmark.mjs");
  assert.ok(fs.existsSync(scriptPath), "scripts/perf-benchmark.mjs must exist");

  const start = performance.now();
  const { stdout } = await execFileAsync(process.execPath, [scriptPath, "--quick", "--json"], {
    cwd: ROOT_DIR,
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const elapsedMs = performance.now() - start;

  // Standalone runs finish in ~1s; keep 6s headroom for full-suite concurrent CPU contention.
  assert.ok(elapsedMs < 6000, `expected --quick --json to finish in <6000ms, got ${elapsedMs.toFixed(1)}ms`);

  const report = JSON.parse(stdout);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.mode, "quick");
  assert.equal(typeof report.generatedAt, "string");
  assert.equal(typeof report.durationMs, "number");
  assert.ok(report.dataset && report.dataset.chatCount >= 1);
  assert.ok(report.dataset.totalChatBytes > 0);
  assert.ok(report.dataset.heavyChatBytes > 0);
  assert.ok(report.dataset.usageLedgerBytes > 0);
  assert.ok(report.dataset.memoryBackupBytes > 0);
  assert.ok(report.dataset.gitFileCount > 0);

  assert.ok(report.metrics && typeof report.metrics === "object");
  for (const key of EXPECTED_METRIC_KEYS) {
    assert.ok(key in report.metrics, `missing metric key: ${key}`);
    const m = report.metrics[key];
    assert.ok(
      ["ok", "partial", "skipped"].includes(m.status),
      `metric ${key} has unexpected status: ${m.status}`,
    );
  }
  assert.equal(report.metrics.chatStoreColdLoad.status === "ok" || report.metrics.chatStoreColdLoad.status === "partial", true);
  assert.equal(report.metrics.sseDeltaBusSizeEstimate.status, "ok");
  assert.equal(report.metrics.inboxAggregatorThroughput.status, "ok");
  assert.equal(typeof report.metrics.inboxAggregatorThroughput.cacheHitRate, "number");
  assert.ok(report.metrics.inboxAggregatorThroughput.cacheHitRate >= 0 && report.metrics.inboxAggregatorThroughput.cacheHitRate <= 1);
  assert.equal(report.metrics.memoryHygieneBackupCache.status, "ok");
  assert.equal(report.metrics.memoryHygieneBackupCache.backupCount, 1);
  assert.equal(report.metrics.usageLedgerWrites.status, "ok");
  assert.equal(report.metrics.checkpointCaptureSnapshot.status, "ok");
  assert.equal(report.metrics.conversationSearch.status, "ok");
  assert.equal(typeof report.metrics.conversationSearch.keywordColdMs, "number");
  assert.equal(typeof report.metrics.conversationSearch.keywordWarmMs, "number");

  // Realistic heavy chat projection schema assertions (apples-to-apples gzip & brotli)
  const proj = report.metrics.chatPayloadProjection;
  assert.equal(proj.status, "ok");
  assert.equal(proj.messageCount, 300);
  assert.equal(proj.workLogEntryCount, 2850);
  assert.ok(proj.resourceBytes >= 180_000, `expected ~200KB resources, got ${proj.resourceBytes}`);
  assert.ok(proj.rawBytesRatio >= 10, `expected raw payload reduction >=10x, got ${proj.rawBytesRatio}x`);
  assert.ok(proj.gzipRatio >= 20, `expected gzip->gzip reduction >=20x, got ${proj.gzipRatio}x`);
  assert.ok(proj.brotliRatio >= 20, `expected brotli->brotli reduction >=20x, got ${proj.brotliRatio}x`);

  if (report.metrics.httpEndToEnd.status === "ok" || report.metrics.httpEndToEnd.status === "partial") {
    const r = report.metrics.httpEndToEnd.root;
    assert.equal("baselineBrotliBytes" in r, false);
    assert.equal(typeof r.wireBytes, "number");
    assert.equal(typeof r.unbundledWireBytes, "number");
  }

  // O(delta) streaming markdown benchmark assertions
  const md = report.metrics.streamMarkdownEngine;
  assert.equal(md.status, "ok");
  assert.equal(md.frames, 200);
  assert.ok(md.docBytes >= 20_000);
  assert.equal(md.fullRebuilds, 0);
  assert.ok(md.speedup >= 20, `expected streamMarkdownEngine speedup >=20x, got ${md.speedup}x (${md.fullParseMs}ms -> ${md.incrementalMs}ms)`);
});

test("stream-markdown-engine uses O(delta) cursor safely across append and mid-prefix rewrite", () => {
  const calls = [];
  const renderer = new IncrementalStreamMarkdownRenderer({
    renderBlockHtml(text, opts = {}) {
      calls.push({ text, bypassCache: Boolean(opts.bypassCache), isTail: Boolean(opts.isTail) });
      return `<p>${text.length}</p>`;
    },
  });

  const block0 = "# Title\n\n";
  const block1 = "First paragraph.\n\n";
  renderer.update(`${block0}${block1}tail 1`);
  assert.equal(renderer._committedEndOffset, block0.length + block1.length);
  assert.equal(renderer.getStats().committedBlocks, 2);
  assert.equal(renderer.getStats().fullRebuilds, 0);

  // Normal append only parses tail delta
  const beforeLen = calls.length;
  renderer.update(`${block0}${block1}tail 1 growing`);
  assert.equal(calls.length - beforeLen, 1);
  assert.equal(calls[calls.length - 1].isTail, true);
  assert.equal(renderer.getStats().fullRebuilds, 0);

  // Mid-prefix mutation invalidates committedPrefix and safely rebuilds
  renderer.update(`# EDITED\n\n${block1}tail 1 growing`);
  assert.ok(renderer.getStats().fullRebuilds >= 1);
  assert.deepEqual(renderer.getCommittedBlocks(), ["# EDITED", "First paragraph."]);
});

test("NativePerfPolicy.swift exists, respects file-size cap, and is wired into macos/main.swift", () => {
  const policyPath = path.join(ROOT_DIR, "macos/sources/NativePerfPolicy.swift");
  const mainSwiftPath = path.join(ROOT_DIR, "macos/main.swift");

  assert.ok(fs.existsSync(policyPath), "macos/sources/NativePerfPolicy.swift must exist");
  const policyLines = countFileLines(policyPath);
  assert.ok(
    policyLines > 0 && policyLines <= DEFAULT_MAX_LINES,
    `NativePerfPolicy.swift must be <= ${DEFAULT_MAX_LINES} lines (got ${policyLines})`,
  );

  const policySrc = fs.readFileSync(policyPath, "utf8");
  assert.match(policySrc, /enum AdaptivePollSchedule/);
  assert.match(policySrc, /enum WebViewSlotLRUPolicy/);
  assert.match(policySrc, /defaultMaxForegroundSlots:\s*Int\s*=\s*6/);
  assert.match(policySrc, /defaultMaxBackgroundSlots:\s*Int\s*=\s*8/);
  assert.match(policySrc, /shouldHoldHighPriorityActivity/);

  const mainSrc = fs.readFileSync(mainSwiftPath, "utf8");
  assert.doesNotMatch(mainSrc, /private func acquireBaseAppNapActivity\(\)/, "permanent base App Nap assertion must be removed");
  assert.match(mainSrc, /NativePerfPolicy\.AdaptivePollSchedule\.computePlan/);
  assert.match(mainSrc, /NativePerfPolicy\.WebViewSlotLRUPolicy\.selectEvictionKeys/);
  assert.match(mainSrc, /evictExcessForegroundSlots/);
  assert.match(mainSrc, /removeAllUserScripts\(\)/);
  assert.match(mainSrc, /removeScriptMessageHandler\(forName:\s*innerBrowserHandlerName\)/);

  const mdLines = countFileLines(path.join(ROOT_DIR, "src/ui/modules/stream-markdown-engine.js"));
  assert.ok(mdLines > 0 && mdLines <= DEFAULT_MAX_LINES, `stream-markdown-engine.js must be <= ${DEFAULT_MAX_LINES} lines (got ${mdLines})`);

  const benchLines = countFileLines(path.join(ROOT_DIR, "scripts/perf-benchmark.mjs"));
  assert.ok(
    benchLines > 0 && benchLines <= DEFAULT_MAX_LINES,
    `scripts/perf-benchmark.mjs must be <= ${DEFAULT_MAX_LINES} lines (got ${benchLines})`,
  );

  const mainLines = countFileLines(mainSwiftPath);
  assert.ok(mainLines <= 18888, `macos/main.swift must be <= 18888 lines (got ${mainLines})`);
});
