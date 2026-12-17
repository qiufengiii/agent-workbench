import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  AgySessionPool,
  AgyStreamSession,
  buildAgyPermissionArgs,
  extractTurnUsage,
  hasEffectiveUsageTokens,
  readConversationTranscriptWorkLog,
  readTranscriptLatestUsage,
  readTranscriptUsageByStep,
  resolveContextWindowMax,
} from "../src/agy-pool.mjs";
import {
  createClaudeStreamState,
  createCodexStreamState,
  parseClaudeStreamEvent,
  parseCodexStreamEvent,
  readCodexRolloutLatestUsage,
  runWithProvider,
} from "../src/provider-adapter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function makeTempDir(prefix = "workbench-agy-usage-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeAgyScript(dir, scriptBody) {
  const scriptPath = path.join(dir, "fake-agy.mjs");
  const wrapped = `#!/usr/bin/env node\n${scriptBody}`;
  fs.writeFileSync(scriptPath, wrapped, { mode: 0o755 });
  return scriptPath;
}

function writeExecutableScript(dir, name, scriptBody) {
  const scriptPath = path.join(dir, name);
  const wrapped = `#!/usr/bin/env node\n${scriptBody}`;
  fs.writeFileSync(scriptPath, wrapped, { mode: 0o755 });
  return scriptPath;
}

test("resolveContextWindowMax returns expected defaults across model families", () => {
  assert.equal(resolveContextWindowMax("gemini-2.5-flash"), 1_000_000);
  assert.equal(resolveContextWindowMax("gemini-2.5-pro"), 1_000_000);
  assert.equal(resolveContextWindowMax("gemini-pro-orchestrator"), 1_000_000);
  assert.equal(resolveContextWindowMax("claude-sonnet-4-5"), 200_000);
  assert.equal(resolveContextWindowMax("claude-opus-4-1"), 200_000);
  assert.equal(resolveContextWindowMax("sonnet"), 200_000);
  assert.equal(resolveContextWindowMax("gpt-5-codex"), 272_000);
  assert.equal(resolveContextWindowMax("gpt-4o"), 272_000);
  assert.equal(resolveContextWindowMax("o3-mini"), 272_000);
  assert.equal(resolveContextWindowMax("unknown-custom-model"), 200_000);
  assert.equal(resolveContextWindowMax(""), 200_000);
});

test("extractTurnUsage parses result objects, deduplicates multi-step updates, and handles agy transcript cache semantics", () => {
  // 1. Empty input -> safe zero defaults
  const empty = extractTurnUsage(null, [], "");
  assert.equal(empty.inputTokens, 0);
  assert.equal(empty.outputTokens, 0);
  assert.equal(empty.cachedTokens, 0);
  assert.equal(empty.thinkingTokens, 0);
  assert.equal(empty.totalTokens, 0);
  assert.equal(empty.contextWindowMax, 200_000);
  assert.equal(empty.contextUsagePct, 0);
  assert.equal(empty.durationMs, 0);

  // 2. Result object with usage fields (Claude 200k window)
  const fromResult = extractTurnUsage(
    {
      model: "claude-sonnet-4-5",
      duration_ms: 4250,
      usage: {
        input_tokens: 120_000,
        cache_read_input_tokens: 30_000,
        output_tokens: 4_000,
        thinking_tokens: 1_500,
      },
    },
    [],
  );
  assert.equal(fromResult.inputTokens, 120_000);
  assert.equal(fromResult.cachedTokens, 30_000);
  assert.equal(fromResult.outputTokens, 4_000);
  assert.equal(fromResult.thinkingTokens, 1_500);
  assert.equal(fromResult.totalTokens, 155_500);
  assert.equal(fromResult.contextTokens, 154_000);
  assert.equal(fromResult.contextWindowMax, 200_000);
  assert.equal(fromResult.contextUsagePct, 77);
  assert.equal(fromResult.durationMs, 4250);

  // 3. Multi-step stream updates with duplicate step_index (ACTIVE then DONE) & agy transcript cache_read_tokens
  const steps = [
    {
      step_index: 2,
      model: "gemini-2.5-pro",
      input_tokens: 40_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      duration_seconds: 1.2,
    },
    // Same step_index=2 updated with final counts -> should deduplicate, NOT double-count!
    {
      step_index: 2,
      model: "gemini-2.5-pro",
      input_tokens: 44_000,
      cache_read_tokens: 0,
      output_tokens: 900,
      duration_seconds: 2.0,
    },
    {
      step_index: 6,
      model: "gemini-2.5-pro",
      input_tokens: 10_000,
      cache_read_tokens: 44_000,
      output_tokens: 600,
      thinking_tokens: 400,
      duration_seconds: 1.5,
    },
  ];
  const fromSteps = extractTurnUsage(null, steps);
  assert.equal(fromSteps.inputTokens, 54_000);
  assert.equal(fromSteps.cachedTokens, 44_000);
  assert.equal(fromSteps.outputTokens, 1_500);
  assert.equal(fromSteps.thinkingTokens, 400);
  assert.equal(fromSteps.totalTokens, 99_900);
  // Latest step context window occupancy = 10_000 + 44_000 + 600 = 54_600 -> 5.5% of 1M
  assert.equal(fromSteps.contextTokens, 54_600);
  assert.equal(fromSteps.contextWindowMax, 1_000_000);
  assert.equal(fromSteps.contextUsagePct, 5.5);
  assert.equal(fromSteps.durationMs, 3500);
});

test("buildAgyPermissionArgs maps permission modes cleanly and preserves backward compatibility when omitted", () => {
  const base = ["--model", "gemini-2.5-pro", "--dangerously-skip-permissions"];
  assert.deepEqual(buildAgyPermissionArgs("", base), base);

  const ro = buildAgyPermissionArgs("readonly", base);
  assert.ok(!ro.includes("--dangerously-skip-permissions"));
  assert.deepEqual(ro.slice(-2), ["--mode", "plan"]);

  const safe = buildAgyPermissionArgs("safe_auto", base);
  assert.ok(!safe.includes("--dangerously-skip-permissions"));
  assert.deepEqual(safe.slice(-2), ["--mode", "accept-edits"]);

  const full = buildAgyPermissionArgs("full_auto", ["--model", "gemini-2.5-pro"]);
  assert.ok(full.includes("--dangerously-skip-permissions"));
});

test("AgyStreamSession streams usage to onProgress, returns final usage, and falls back to transcript.jsonl", async () => {
  const dir = makeTempDir();
  const brainDir = path.join(dir, "brain");
  const convId = "conv-usage-101";
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptFile = path.join(logsDir, "transcript.jsonl");

  const fakeAgy = writeFakeAgyScript(
    dir,
    `
import fs from "node:fs";
import readline from "node:readline";
const transcriptFile = process.env.TEST_TRANSCRIPT_FILE;
const argsOut = process.env.TEST_ARGS_OUT;
if (argsOut) fs.writeFileSync(argsOut, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ event: "init", conversation_id: "${convId}", model: "gemini-2.5-pro" }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  // Write transcript usage row to simulate agy CLI persisting PLANNER_RESPONSE
  const rows = [
    JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "hello" }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      model: "gemini-2.5-pro",
      input_tokens: 12000,
      cache_read_tokens: 38000,
      output_tokens: 800,
      thinking: "analyzing request",
    }),
  ];
  fs.writeFileSync(transcriptFile, rows.join("\\n") + "\\n");

  console.log(JSON.stringify({
    event: "step_update",
    conversation_id: "${convId}",
    step_update: {
      step_index: 1,
      step_type: "user_input",
      state: "DONE",
    },
  }));
  console.log(JSON.stringify({
    event: "step_update",
    conversation_id: "${convId}",
    step_update: {
      step_index: 2,
      step_type: "agent_response",
      state: "DONE",
      duration_seconds: 1.4,
      usage: { thinking_tokens: 350 },
    },
  }));
  console.log(JSON.stringify({
    event: "result",
    conversation_id: "${convId}",
    result: {
      status: "SUCCESS",
      conversation_id: "${convId}",
      response: "done with usage",
      duration_ms: 1450,
    },
  }));
});
`,
  );

  const argsFile = path.join(dir, "spawned-args.json");
  const session = new AgyStreamSession({
    agyBin: fakeAgy,
    args: ["--model", "gemini-2.5-pro"],
    cwd: dir,
    permissionMode: "safe_auto",
    brainDirs: [brainDir],
    env: {
      TEST_TRANSCRIPT_FILE: transcriptFile,
      TEST_ARGS_OUT: argsFile,
    },
  });

  try {
    const progressEvents = [];
    const result = await session.sendTurn("run check", 10_000, {
      onProgress: (p) => progressEvents.push(p),
    });

    assert.equal(result.response, "done with usage");
    assert.ok(result.usage, "turn result should include usage");
    assert.equal(result.usage.inputTokens, 12_000);
    assert.equal(result.usage.cachedTokens, 38_000);
    assert.equal(result.usage.outputTokens, 800);
    assert.equal(result.usage.thinkingTokens, 350);
    assert.equal(result.usage.contextWindowMax, 1_000_000);
    assert.equal(result.usage.contextUsagePct, 5.1);
    assert.equal(result.usage.durationMs, 1450);

    assert.ok(progressEvents.length >= 1, "onProgress should fire");
    const lastProg = progressEvents[progressEvents.length - 1];
    assert.ok(lastProg.usage, "onProgress should receive usage");
    assert.equal(lastProg.usage.inputTokens, 12_000);
    assert.equal(lastProg.usage.cachedTokens, 38_000);

    const spawnedArgs = JSON.parse(fs.readFileSync(argsFile, "utf8"));
    assert.ok(spawnedArgs.includes("--mode"));
    assert.ok(spawnedArgs.includes("accept-edits"));

    // Verify transcript readers directly
    const stepMap = readTranscriptUsageByStep(convId, { brainDirs: [brainDir] });
    assert.equal(stepMap.size, 1);
    assert.equal(stepMap.get(2).cache_read_tokens, 38_000);

    const hist = readConversationTranscriptWorkLog(convId, { brainDirs: [brainDir] });
    assert.equal(hist.found, true);
    assert.equal(hist.turns[0].usage.cachedTokens, 38_000);
  } finally {
    await session.closeAndWait();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgySessionPool maintains backward compatibility and propagates usage", async () => {
  const dir = makeTempDir();
  const fakeAgy = writeFakeAgyScript(
    dir,
    `
import readline from "node:readline";
console.log(JSON.stringify({ event: "init", conversation_id: "pool-conv-1" }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  console.log(JSON.stringify({
    event: "result",
    conversation_id: "pool-conv-1",
    result: {
      status: "SUCCESS",
      conversation_id: "pool-conv-1",
      response: "pool ok",
      usage: { input_tokens: 2000, output_tokens: 300, cached_tokens: 500 },
      duration_ms: 420,
    },
  }));
});
`,
  );

  const pool = new AgySessionPool({
    agyBin: fakeAgy,
    cwd: dir,
    enableStandby: false,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const { result } = await pool.runMainTurn({ prompt: "ping", timeoutMs: 10_000 });
    assert.equal(result.response, "pool ok");
    assert.equal(result.usage.inputTokens, 2000);
    assert.equal(result.usage.outputTokens, 300);
    assert.equal(result.usage.cachedTokens, 500);
    assert.equal(result.usage.durationMs, 420);
  } finally {
    pool.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkbenchContextMeter UI component renders watermark levels, tooltip metrics, and binds idempotent /compact clicks", () => {
  const code = fs.readFileSync(path.join(UI_DIR, "context-meter.js"), "utf8");
  const sandbox = { window: {}, console };
  vm.runInNewContext(code, sandbox);
  const meter = sandbox.window.WorkbenchContextMeter;
  assert.ok(meter && typeof meter.renderHtml === "function" && typeof meter.bindEvents === "function");

  // 1. Normal usage (<75%) -> no auto compact button
  const normalHtml = meter.renderHtml(
    {
      inputTokens: 40_000,
      outputTokens: 2_000,
      cachedTokens: 15_000,
      thinkingTokens: 800,
      totalTokens: 42_800,
      contextWindowMax: 200_000,
      contextUsagePct: 21.4,
      durationMs: 2400,
      model: "claude-sonnet-4-5",
    },
    { chatId: "chat_1", memberId: "mem_1" },
  );
  assert.match(normalHtml, /level-normal/);
  assert.match(normalHtml, /21%/);
  assert.match(normalHtml, /40,000/);
  assert.match(normalHtml, /15,000/);
  assert.match(normalHtml, /800/);
  assert.ok(!normalHtml.includes('data-ctx-action="compact"'));

  // 2. Warn usage (>=75%) -> amber warning + auto compact button
  const warnHtml = meter.renderHtml(
    {
      inputTokens: 150_000,
      outputTokens: 6_000,
      cachedTokens: 40_000,
      thinkingTokens: 1_200,
      contextWindowMax: 200_000,
      contextUsagePct: 78,
    },
    { chatId: "chat_1", memberId: "mem_1" },
  );
  assert.match(warnHtml, /level-warn/);
  assert.match(warnHtml, /data-ctx-action="compact"/);
  assert.match(warnHtml, /压缩 \/compact/);

  // 3. Danger usage (>=90%) -> red alert
  const dangerHtml = meter.renderHtml({
    inputTokens: 185_000,
    outputTokens: 5_000,
    contextWindowMax: 200_000,
    contextUsagePct: 95,
  });
  assert.match(dangerHtml, /level-danger/);

  // 4. bindEvents idempotency and callback payload
  const listeners = new Map();
  const fakeBtn = {
    disabled: false,
    getAttribute(k) {
      const attrs = { "data-ctx-action": "compact", "data-ctx-chat-id": "chat_9", "data-ctx-member-id": "mem_2", "data-ctx-pct": "82" };
      return attrs[k] ?? null;
    },
    closest(sel) {
      return sel === '[data-ctx-action="compact"]' ? fakeBtn : null;
    },
  };
  const fakeRoot = {
    contains(el) {
      return el === fakeBtn;
    },
    addEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((f) => f !== fn));
    },
  };

  const calls = [];
  meter.bindEvents(fakeRoot, { onCompact: (info) => calls.push({ v: 1, ...info }) });
  const unbind = meter.bindEvents(fakeRoot, { onCompact: (info) => calls.push({ v: 2, ...info }) });
  assert.equal(listeners.get("click").length, 1, "bindEvents should not attach duplicate listeners");

  listeners.get("click")[0]({ target: fakeBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].v, 2);
  assert.equal(calls[0].chatId, "chat_9");
  assert.equal(calls[0].memberId, "mem_2");
  assert.equal(calls[0].pct, 82);

  unbind();
  assert.equal(listeners.get("click").length, 0);
});

test("extractTurnUsage enforces single-step context occupancy over cumulative result (0-step, 1-step, multi-step, out-of-order, reliable flags)", () => {
  // 0-step empty -> unreliable
  const empty = extractTurnUsage(null, [], "");
  assert.equal(empty.contextTokens, 0);
  assert.equal(empty.contextUsagePct, 0);
  assert.equal(empty.contextUsageReliable, false);

  // 1-step agy transcript + huge session-cumulative result (reproduces 13.45M/1M bug)
  const singleStepWithCumulativeResult = extractTurnUsage(
    {
      model: "gemini-2.5-pro",
      usage: {
        input_tokens: 344_403,
        cache_read_tokens: 13_033_732,
        output_tokens: 69_449,
        thinking_tokens: 34_533,
        total_tokens: 413_852,
      },
    },
    [
      {
        step_index: 195,
        model: "gemini-2.5-pro",
        input_tokens: 2_496,
        cache_read_tokens: 276_397,
        output_tokens: 3_284,
      },
    ],
    "gemini-2.5-pro",
  );
  assert.equal(singleStepWithCumulativeResult.contextTokens, 282_177);
  assert.equal(singleStepWithCumulativeResult.contextWindowMax, 1_000_000);
  assert.equal(singleStepWithCumulativeResult.contextUsagePct, 28.2);
  assert.equal(singleStepWithCumulativeResult.contextUsageReliable, true);
  // Preserves turn/result billed totals for backward compatibility
  assert.equal(singleStepWithCumulativeResult.inputTokens, 344_403);
  assert.equal(singleStepWithCumulativeResult.cachedTokens, 13_033_732);
  assert.equal(singleStepWithCumulativeResult.outputTokens, 69_449);

  // 0-step fallback with window-exceeding cumulative result -> MUST NOT report 100% / 13.45M as reliable context
  const zeroStepOverflow = extractTurnUsage(
    {
      model: "gemini-2.5-pro",
      usage: {
        input_tokens: 344_403,
        cache_read_tokens: 13_033_732,
        output_tokens: 69_449,
      },
    },
    [],
    "gemini-2.5-pro",
  );
  assert.equal(zeroStepOverflow.contextTokens, 0);
  assert.equal(zeroStepOverflow.contextUsagePct, 0);
  assert.equal(zeroStepOverflow.contextUsageReliable, false);
  assert.equal(zeroStepOverflow.inputTokens, 344_403);
  assert.equal(zeroStepOverflow.cachedTokens, 13_033_732);

  // 0-step fallback with moderate cumulative result explicitly marked resultIsCumulative -> unreliable
  const zeroStepMarkedCumulative = extractTurnUsage(
    {
      model: "gemini-2.5-pro",
      usage: { input_tokens: 120_000, cache_read_tokens: 730_000, output_tokens: 5_000 },
    },
    [],
    "gemini-2.5-pro",
    { resultIsCumulative: true },
  );
  assert.equal(zeroStepMarkedCumulative.contextTokens, 0);
  assert.equal(zeroStepMarkedCumulative.contextUsagePct, 0);
  assert.equal(zeroStepMarkedCumulative.contextUsageReliable, false);

  // 0-step fallback with multi-turn result hint (num_turns > 1) -> unreliable
  const multiTurnResultOnly = extractTurnUsage(
    {
      model: "claude-sonnet-4-5",
      num_turns: 4,
      usage: { input_tokens: 30_000, cache_read_input_tokens: 140_000, output_tokens: 2_000 },
    },
    [],
  );
  assert.equal(multiTurnResultOnly.contextTokens, 0);
  assert.equal(multiTurnResultOnly.contextUsagePct, 0);
  assert.equal(multiTurnResultOnly.contextUsageReliable, false);

  // 0-step single-call non-cumulative result within window -> reliable
  const singleResultOk = extractTurnUsage(
    {
      model: "claude-sonnet-4-5",
      num_turns: 1,
      usage: { input_tokens: 20_000, cache_read_input_tokens: 80_000, output_tokens: 2_000 },
    },
    [],
  );
  assert.equal(singleResultOk.contextTokens, 102_000);
  assert.equal(singleResultOk.contextUsagePct, 51);
  assert.equal(singleResultOk.contextUsageReliable, true);

  // Multi-step progression with out-of-order step_index + trailing thinking-only update (must not clobber contextTokens)
  const multiProgressive = extractTurnUsage(
    {
      model: "gemini-2.5-pro",
      usage: { input_tokens: 900_000, cache_read_tokens: 4_000_000, output_tokens: 20_000 },
    },
    [
      { step_index: 10, input_tokens: 3_000, cache_read_tokens: 270_000, output_tokens: 1_500 },
      { step_index: 6, input_tokens: 2_500, cache_read_tokens: 240_000, output_tokens: 1_000 },
      { step_index: 12, usage: { thinking_tokens: 450 } },
    ],
    "gemini-2.5-pro",
  );
  // Highest step with real prompt context is step 10: 3000 + 270000 + 1500 = 274500 (step 12 thinking-only does not overwrite it)
  assert.equal(multiProgressive.contextTokens, 274_500);
  assert.equal(multiProgressive.contextUsagePct, 27.5);
  assert.equal(multiProgressive.contextUsageReliable, true);

  // Thinking-only step without any input/cache/total -> unreliable zero context
  const thinkingOnly = extractTurnUsage(null, [{ step_index: 2, usage: { thinking_tokens: 350 } }], "gemini-2.5-pro");
  assert.equal(thinkingOnly.thinkingTokens, 350);
  assert.equal(thinkingOnly.contextTokens, 0);
  assert.equal(thinkingOnly.contextUsagePct, 0);
  assert.equal(thinkingOnly.contextUsageReliable, false);

  // Stale fallbackContextStep keeps bounded watermark while explicitly marking contextUsageReliable=false
  const staleFallback = extractTurnUsage(
    {
      model: "gemini-2.5-pro",
      usage: { input_tokens: 400_000, cache_read_tokens: 4_360_000, output_tokens: 20_000 },
    },
    [],
    "gemini-2.5-pro",
    {
      resultIsCumulative: true,
      fallbackContextStep: {
        step_index: 193,
        input_tokens: 2_800,
        cache_read_tokens: 273_600,
        output_tokens: 1_600,
      },
    },
  );
  assert.equal(staleFallback.contextTokens, 278_000);
  assert.equal(staleFallback.contextUsagePct, 27.8);
  assert.equal(staleFallback.contextUsageReliable, false);
});

test("AgyStreamSession handles 1-step turn with cumulative result, missing/shifted minStepIndex, and zero-field stream step merge without clobbering", async () => {
  const dir = makeTempDir("workbench-agy-single-step-");
  const brainDir = path.join(dir, "brain");
  const convId = "conv-resumed-540";
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptFile = path.join(logsDir, "transcript.jsonl");

  // Pre-seed historical turns in transcript (steps 1..193) to simulate a resumed long conversation
  const preSeedRows = [
    JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "old turn" }),
    JSON.stringify({
      step_index: 193,
      type: "PLANNER_RESPONSE",
      model: "gemini-2.5-pro",
      input_tokens: 2796,
      cache_read_tokens: 273603,
      output_tokens: 1644,
    }),
  ];
  fs.writeFileSync(transcriptFile, preSeedRows.join("\n") + "\n");

  const fakeAgy = writeFakeAgyScript(
    dir,
    `
import fs from "node:fs";
import readline from "node:readline";
const transcriptFile = process.env.TEST_TRANSCRIPT_FILE;
let turn = 0;
console.log(JSON.stringify({ event: "init", conversation_id: "${convId}", model: "gemini-2.5-pro" }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  turn++;
  if (turn === 1) {
    // Turn 1: NO user_input step_update (minStepIndex stays null), stream step_update has usage with 0s + thinking_tokens,
    // transcript has single new PLANNER_RESPONSE at step 195, result has huge session-cumulative tokens (13.45M).
    fs.appendFileSync(
      transcriptFile,
      JSON.stringify({ step_index: 194, type: "USER_INPUT", content: "new turn 1" }) + "\\n" +
      JSON.stringify({
        step_index: 195,
        type: "PLANNER_RESPONSE",
        model: "gemini-2.5-pro",
        input_tokens: 2496,
        cache_read_tokens: 276397,
        output_tokens: 3284,
      }) + "\\n",
    );
    console.log(JSON.stringify({
      event: "step_update",
      conversation_id: "${convId}",
      step_update: {
        step_index: 195,
        step_type: "agent_response",
        state: "DONE",
        duration_seconds: 2.5,
        usage: { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, thinking_tokens: 420 },
      },
    }));
    console.log(JSON.stringify({
      event: "result",
      conversation_id: "${convId}",
      result: {
        status: "SUCCESS",
        conversation_id: "${convId}",
        response: "turn 1 done",
        duration_ms: 2600,
        usage: {
          input_tokens: 344403,
          cache_read_tokens: 13033732,
          output_tokens: 69449,
          thinking_tokens: 34533,
          total_tokens: 413852,
        },
      },
    }));
    return;
  }
  if (turn === 2) {
    // Turn 2: shifted user_input minStepIndex (200 > transcript step 197), fresh transcript row 197 should still be recovered reliably
    fs.appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 197,
        type: "PLANNER_RESPONSE",
        model: "gemini-2.5-pro",
        input_tokens: 4000,
        cache_read_tokens: 280000,
        output_tokens: 1000,
      }) + "\\n",
    );
    console.log(JSON.stringify({
      event: "step_update",
      conversation_id: "${convId}",
      step_update: { step_index: 200, step_type: "user_input", state: "DONE" },
    }));
    console.log(JSON.stringify({
      event: "result",
      conversation_id: "${convId}",
      result: {
        status: "SUCCESS",
        conversation_id: "${convId}",
        response: "turn 2 done",
        usage: { input_tokens: 350000, cache_read_tokens: 13500000, output_tokens: 71000 },
      },
    }));
    return;
  }
  // Turn 3: no new PLANNER_RESPONSE written to transcript -> falls back to latest pre-turn step (197) with contextUsageReliable=false
  console.log(JSON.stringify({
    event: "result",
    conversation_id: "${convId}",
    result: {
      status: "SUCCESS",
      conversation_id: "${convId}",
      response: "turn 3 done",
      usage: { input_tokens: 360000, cache_read_tokens: 14000000, output_tokens: 72000 },
    },
  }));
});
`,
  );

  const session = new AgyStreamSession({
    agyBin: fakeAgy,
    args: ["--resume", convId, "--model", "gemini-2.5-pro"],
    cwd: dir,
    brainDirs: [brainDir],
    env: { TEST_TRANSCRIPT_FILE: transcriptFile },
  });

  try {
    // Turn 1: single step + cumulative result + zero-field nested usage in stream step
    const r1 = await session.sendTurn("turn 1", 10_000);
    assert.equal(r1.usage.contextTokens, 282_177);
    assert.equal(r1.usage.contextWindowMax, 1_000_000);
    assert.equal(r1.usage.contextUsagePct, 28.2);
    assert.equal(r1.usage.contextUsageReliable, true);
    assert.equal(r1.usage.thinkingTokens, 34_533);

    // Turn 2: shifted minStepIndex still recovers fresh step 197 reliably
    const r2 = await session.sendTurn("turn 2", 10_000);
    assert.equal(r2.usage.contextTokens, 285_000);
    assert.equal(r2.usage.contextUsagePct, 28.5);
    assert.equal(r2.usage.contextUsageReliable, true);

    // Turn 3: no new transcript row -> bounded stale step 197, NEVER 14M/100%, and marked unreliable
    const r3 = await session.sendTurn("turn 3", 10_000);
    assert.equal(r3.usage.contextTokens, 285_000);
    assert.equal(r3.usage.contextUsagePct, 28.5);
    assert.equal(r3.usage.contextUsageReliable, false);

    // Direct helper check
    const latest = readTranscriptLatestUsage(convId, { brainDirs: [brainDir] });
    assert.equal(latest.step_index, 197);
  } finally {
    await session.closeAndWait();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex adapter extracts single-step last_token_usage from rollout or stdout token_count and refuses cumulative multi-step turn.completed as reliable context", async () => {
  const dir = makeTempDir("workbench-codex-usage-");
  const codexHome = path.join(dir, ".codex");
  const dayDir = path.join(codexHome, "sessions", "2026", "12", "17");
  fs.mkdirSync(dayDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    'model = "demo/custom-922k"\nmodel_context_window = 922000\n',
    "utf8",
  );

  // 1. Codex multi-tool turn WITH rollout file containing last_token_usage (reproduces 26.5M/922K bug -> fixed to 210K/922K = 22.8%)
  const threadWithRollout = "01a2796b-75a0-7632-9a81-8caa2168160c";
  const rolloutFile = path.join(dayDir, `rollout-2026-12-17T10-00-00-${threadWithRollout}.jsonl`);
  const fakeCodexWithRollout = writeExecutableScript(
    dir,
    "fake-codex-rollout.mjs",
    `
import fs from "node:fs";
process.stdin.resume();
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(rolloutFile)}, [
    JSON.stringify({ type: "session_meta", payload: { id: ${JSON.stringify(threadWithRollout)} } }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 26442882, cached_input_tokens: 21355264, output_tokens: 101933, reasoning_output_tokens: 21806, total_tokens: 26544815 },
          last_token_usage: { input_tokens: 207873, cached_input_tokens: 190976, output_tokens: 2348, reasoning_output_tokens: 72, total_tokens: 210221 },
          model_context_window: 475000,
        },
      },
    }),
  ].join("\\n") + "\\n");
  console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(threadWithRollout)} }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "npm test", aggregated_output: "ok", exit_code: 0, status: "completed" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Done." } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 26442882, cached_input_tokens: 21355264, output_tokens: 101933 } }));
});
`,
  );

  // 2. Codex multi-tool turn WITHOUT rollout file -> cumulative 26.5M/922K must NOT be passed off as reliable context
  const fakeCodexCumulativeOnly = writeExecutableScript(
    dir,
    "fake-codex-cum-only.mjs",
    `
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-no-rollout-99" }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "ls", aggregated_output: "ok", exit_code: 0, status: "completed" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Done without rollout." } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 26442882, cached_input_tokens: 21355264, output_tokens: 101933 } }));
});
`,
  );

  // 3. Codex turn emitting stdout token_count directly
  const fakeCodexStdoutTokenCount = writeExecutableScript(
    dir,
    "fake-codex-stdout-tc.mjs",
    `
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-stdout-tc-1" }));
  console.log(JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 140000, cached_input_tokens: 110000, output_tokens: 2000, reasoning_output_tokens: 300, total_tokens: 142000 },
        model_context_window: 400000,
      },
    },
  }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "echo hi", aggregated_output: "hi", exit_code: 0, status: "completed" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Stdout token_count ok." } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 4500000, cached_input_tokens: 3900000, output_tokens: 18000 } }));
});
`,
  );

  try {
    const rRollout = await runWithProvider({
      provider: "codex",
      bin: fakeCodexWithRollout,
      prompt: "Run tests",
      cwd: dir,
      model: "demo/custom-922k",
      env: { CODEX_HOME: codexHome },
    });
    assert.equal(rRollout.usage.contextTokens, 210_221);
    assert.equal(rRollout.usage.contextWindowMax, 922_000);
    assert.equal(rRollout.usage.contextUsagePct, 22.8);
    assert.equal(rRollout.usage.contextUsageReliable, true);
    assert.equal(rRollout.usage.inputTokens, 26_442_882);
    assert.equal(rRollout.usage.cachedTokens, 21_355_264);

    // Direct rollout reader check & minByteOffset stale-protection
    const directRec = readCodexRolloutLatestUsage(threadWithRollout, { codexHome });
    assert.equal(directRec.usage.input_tokens, 207_873);
    const fullSize = fs.statSync(rolloutFile).size;
    const staleRec = readCodexRolloutLatestUsage(threadWithRollout, { codexHome, minByteOffset: fullSize });
    assert.equal(staleRec, null, "Unchanged rollout file on resumed turn must not return stale pre-turn usage");

    const rCumOnly = await runWithProvider({
      provider: "codex",
      bin: fakeCodexCumulativeOnly,
      prompt: "Run without rollout",
      cwd: dir,
      model: "demo/custom-922k",
      env: { CODEX_HOME: codexHome },
    });
    assert.equal(rCumOnly.usage.contextTokens, 0);
    assert.equal(rCumOnly.usage.contextUsagePct, 0);
    assert.equal(rCumOnly.usage.contextUsageReliable, false);
    assert.equal(rCumOnly.usage.inputTokens, 26_442_882);
    assert.equal(rCumOnly.usage.totalTokens, 26_544_815);

    const rStdoutTc = await runWithProvider({
      provider: "codex",
      bin: fakeCodexStdoutTokenCount,
      prompt: "Run stdout tc",
      cwd: dir,
      model: "demo/custom-922k",
      env: { CODEX_HOME: codexHome },
    });
    assert.equal(rStdoutTc.usage.contextTokens, 142_000);
    assert.equal(rStdoutTc.usage.contextUsagePct, 15.4);
    assert.equal(rStdoutTc.usage.contextUsageReliable, true);
    assert.equal(rStdoutTc.usage.thinkingTokens, 300);

    // Unit-level parseCodexStreamEvent: turn.completed does NOT push cumulative usage into state.usageSteps
    const cState = createCodexStreamState("gpt-5", { contextWindowMax: 272_000 });
    parseCodexStreamEvent(
      { type: "turn.completed", usage: { input_tokens: 9_000_000, cached_input_tokens: 7_000_000, output_tokens: 50_000 } },
      cState,
    );
    assert.equal(cState.usageSteps.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude stream parser deduplicates same message.id, isolates subagent usage, and prefers last single-step assistant context over cumulative result", () => {
  const state = createClaudeStreamState("claude-sonnet-4-5");
  // Step 1 split across two assistant chunks sharing message.id = msg_1
  parseClaudeStreamEvent(
    {
      type: "assistant",
      session_id: "claude-s1",
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 1_000, cache_read_input_tokens: 50_000, output_tokens: 10 },
        content: [{ type: "thinking", thinking: "thinking..." }],
      },
    },
    state,
  );
  parseClaudeStreamEvent(
    {
      type: "assistant",
      session_id: "claude-s1",
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 1_000, cache_read_input_tokens: 50_000, output_tokens: 200 },
        content: [{ type: "tool_use", id: "tu_sub", name: "Task", input: { prompt: "sub" } }],
      },
    },
    state,
  );
  // Subagent assistant event (parent_tool_use_id set) -> MUST NOT overwrite main context window
  parseClaudeStreamEvent(
    {
      type: "assistant",
      session_id: "claude-s1",
      parent_tool_use_id: "tu_sub",
      message: {
        id: "msg_sub_1",
        model: "claude-haiku-4-5",
        usage: { input_tokens: 500, cache_read_input_tokens: 2_000, output_tokens: 80 },
        content: [{ type: "text", text: "subagent result" }],
      },
    },
    state,
  );
  // Step 2 main assistant reply after tool result
  parseClaudeStreamEvent(
    {
      type: "assistant",
      session_id: "claude-s1",
      message: {
        id: "msg_2",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 2_000, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 3_000, output_tokens: 500 },
        content: [{ type: "text", text: "final answer" }],
      },
    },
    state,
  );
  // Final cumulative result across multi-turn + subagent
  parseClaudeStreamEvent(
    {
      type: "result",
      subtype: "success",
      num_turns: 3,
      duration_ms: 3200,
      result: "final answer",
      usage: { input_tokens: 15_000, cache_read_input_tokens: 350_000, output_tokens: 3_000 },
      modelUsage: {
        "claude-haiku-4-5": { contextWindow: 200_000 },
        "claude-sonnet-4-5": { contextWindow: 200_000 },
      },
    },
    state,
  );

  // Mid-turn dedup check (without result): msg_1 was NOT double-counted
  const midUsage = extractTurnUsage(null, state.usageSteps, state.model);
  assert.equal(midUsage.inputTokens, 3_000);
  assert.equal(midUsage.cachedTokens, 113_000);
  assert.equal(midUsage.outputTokens, 700);
  assert.equal(midUsage.contextTokens, 65_500);
  assert.equal(midUsage.contextUsageReliable, true);

  // Final usage with cumulative result: contextTokens MUST stay at msg_2's 65_500 (32.8%), NOT cumulative 368_000!
  const finalUsage = extractTurnUsage(state.finalResultObj, state.usageSteps, state.model, {
    resultIsCumulative: true,
  });
  assert.equal(finalUsage.contextTokens, 65_500);
  assert.equal(finalUsage.contextWindowMax, 200_000);
  assert.equal(finalUsage.contextUsagePct, 32.8);
  assert.equal(finalUsage.contextUsageReliable, true);
});

test("onProgress omits all-zero usage on Turn 2 early progress events across agy, codex, and claude while keeping strict contextUsageReliable contract", async () => {
  // Helper sanity check
  assert.equal(hasEffectiveUsageTokens(null), false);
  assert.equal(
    hasEffectiveUsageTokens({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      durationMs: 1200,
      contextUsageReliable: false,
    }),
    false,
  );
  assert.equal(hasEffectiveUsageTokens({ totalTokens: 200, contextTokens: 0 }), true);

  // 1. Codex: Turn 2 / early turn.started + tool item without tokens -> usage MUST be null until real single-step tokens arrive
  const codexState = createCodexStreamState("gpt-5-codex", { contextWindowMax: 272_000, isResumed: true });
  const pTurnStart = parseCodexStreamEvent({ type: "turn.started" }, codexState);
  assert.ok(pTurnStart);
  assert.equal(pTurnStart.usage, null, "Codex turn.started must not emit all-zero usage");

  const pToolActive = parseCodexStreamEvent(
    {
      type: "item.started",
      item: { id: "cmd_1", type: "command_execution", command: "git status" },
    },
    codexState,
  );
  assert.ok(pToolActive);
  assert.equal(pToolActive.usage, null, "Codex early tool progress without tokens must not emit all-zero usage");

  // Once token_count supplies real single-step usage, subsequent progress emits reliable context usage
  parseCodexStreamEvent(
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 95_000, cached_input_tokens: 80_000, output_tokens: 1_000, total_tokens: 96_000 },
        },
      },
    },
    codexState,
  );
  const pToolDone = parseCodexStreamEvent(
    {
      type: "item.completed",
      item: { id: "cmd_1", type: "command_execution", command: "git status", aggregated_output: "clean", exit_code: 0 },
    },
    codexState,
  );
  assert.ok(pToolDone?.usage);
  assert.equal(pToolDone.usage.contextTokens, 96_000);
  assert.equal(pToolDone.usage.contextUsageReliable, true);

  // 2. Claude: early assistant without usage / subagent assistant / tool_result -> usage MUST be null;
  // partial thinking-only usage -> contextTokens=0, contextUsagePct=0, contextUsageReliable=false
  const claudeState = createClaudeStreamState("claude-sonnet-4-5");
  const pClaudeNoUsage = parseClaudeStreamEvent(
    {
      type: "assistant",
      session_id: "claude-t2",
      message: {
        id: "msg_early",
        model: "claude-sonnet-4-5",
        content: [{ type: "tool_use", id: "tu_early", name: "Bash", input: { command: "ls" } }],
      },
    },
    claudeState,
  );
  assert.ok(pClaudeNoUsage);
  assert.equal(pClaudeNoUsage.usage, null, "Claude early assistant event without tokens must not emit all-zero usage");

  const pClaudeToolRes = parseClaudeStreamEvent(
    {
      type: "user",
      session_id: "claude-t2",
      message: {
        content: [{ type: "tool_result", tool_use_id: "tu_early", content: "ok", is_error: false }],
      },
    },
    claudeState,
  );
  assert.ok(pClaudeToolRes);
  assert.equal(pClaudeToolRes.usage, null, "Claude tool_result before any token data must not emit all-zero usage");

  const pClaudeThinkingOnly = parseClaudeStreamEvent(
    {
      type: "assistant",
      session_id: "claude-t2",
      message: {
        id: "msg_think_only",
        model: "claude-sonnet-4-5",
        usage: { thinking_tokens: 180 },
        content: [{ type: "thinking", thinking: "checking..." }],
      },
    },
    claudeState,
  );
  assert.ok(pClaudeThinkingOnly?.usage);
  assert.equal(pClaudeThinkingOnly.usage.thinkingTokens, 180);
  assert.equal(pClaudeThinkingOnly.usage.contextTokens, 0);
  assert.equal(pClaudeThinkingOnly.usage.contextUsagePct, 0);
  assert.equal(pClaudeThinkingOnly.usage.contextUsageReliable, false);

  // 3. AgyStreamSession Turn 2: first onProgress events before Turn 2 tokens (tool ACTIVE & duration-only agent_response ACTIVE)
  // MUST pass usage: null (neither all-zero nor stale Turn 1 transcript fallback), then partial thinking-only strictly has
  // contextUsageReliable: false, and once Turn 2 writes PLANNER_RESPONSE it emits real single-step usage.
  const dir = makeTempDir("workbench-agy-turn2-prog-");
  const brainDir = path.join(dir, "brain");
  const convId = "conv-turn2-prog-1";
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptFile = path.join(logsDir, "transcript.jsonl");

  const fakeAgy = writeFakeAgyScript(
    dir,
    `
import fs from "node:fs";
import readline from "node:readline";
const transcriptFile = process.env.TEST_TRANSCRIPT_FILE;
let turn = 0;
console.log(JSON.stringify({ event: "init", conversation_id: "${convId}", model: "gemini-2.5-pro" }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  turn++;
  if (turn === 1) {
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "turn 1" }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          model: "gemini-2.5-pro",
          input_tokens: 20_000,
          cache_read_tokens: 260_000,
          output_tokens: 2_000,
        }),
      ].join("\\n") + "\\n",
    );
    console.log(JSON.stringify({
      event: "step_update",
      conversation_id: "${convId}",
      step_update: { step_index: 1, step_type: "user_input", state: "DONE" },
    }));
    console.log(JSON.stringify({
      event: "step_update",
      conversation_id: "${convId}",
      step_update: { step_index: 2, step_type: "agent_response", state: "DONE", duration_seconds: 1.0 },
    }));
    console.log(JSON.stringify({
      event: "result",
      conversation_id: "${convId}",
      result: { status: "SUCCESS", conversation_id: "${convId}", response: "turn 1 ok", duration_ms: 1000 },
    }));
    return;
  }

  // Turn 2: emit early tool ACTIVE (0 tokens), duration-only agent_response ACTIVE (0 tokens),
  // thinking-only agent_response ACTIVE (partial non-context tokens), then asynchronously write PLANNER_RESPONSE and finish
  console.log(JSON.stringify({
    event: "step_update",
    conversation_id: "${convId}",
    step_update: { step_index: 3, step_type: "user_input", state: "DONE" },
  }));
  console.log(JSON.stringify({
    event: "step_update",
    conversation_id: "${convId}",
    step_update: {
      step_index: 4,
      step_type: "tool",
      state: "ACTIVE",
      tool_name: "read_file",
      tool_info: { name: "read_file", parameters: { Path: "README.md" } },
    },
  }));
  setTimeout(() => {
    console.log(JSON.stringify({
      event: "step_update",
      conversation_id: "${convId}",
      step_update: {
        step_index: 5,
        step_type: "agent_response",
        state: "ACTIVE",
        duration_seconds: 0.5,
      },
    }));
  }, 40);
  setTimeout(() => {
    console.log(JSON.stringify({
      event: "step_update",
      conversation_id: "${convId}",
      step_update: {
        step_index: 5,
        step_type: "agent_response",
        state: "ACTIVE",
        duration_seconds: 0.9,
        usage: { thinking_tokens: 260 },
      },
    }));
  }, 90);
  setTimeout(() => {
    fs.appendFileSync(
      transcriptFile,
      JSON.stringify({ step_index: 3, type: "USER_INPUT", content: "turn 2" }) + "\\n" +
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        model: "gemini-2.5-pro",
        input_tokens: 4_000,
        cache_read_tokens: 281_000,
        output_tokens: 1_000,
      }) + "\\n",
    );
    console.log(JSON.stringify({
      event: "step_update",
      conversation_id: "${convId}",
      step_update: {
        step_index: 5,
        step_type: "agent_response",
        state: "DONE",
        duration_seconds: 1.4,
        usage: { thinking_tokens: 260 },
      },
    }));
    console.log(JSON.stringify({
      event: "result",
      conversation_id: "${convId}",
      result: {
        status: "SUCCESS",
        conversation_id: "${convId}",
        response: "turn 2 ok",
        duration_ms: 1500,
        usage: { input_tokens: 24_000, cache_read_tokens: 541_000, output_tokens: 3_000 },
      },
    }));
  }, 150);
});
`,
  );

  const session = new AgyStreamSession({
    agyBin: fakeAgy,
    args: ["--model", "gemini-2.5-pro"],
    cwd: dir,
    brainDirs: [brainDir],
    env: { TEST_TRANSCRIPT_FILE: transcriptFile },
  });

  try {
    const r1 = await session.sendTurn("turn 1", 10_000);
    assert.equal(r1.usage.contextTokens, 282_000);
    assert.equal(r1.usage.contextUsagePct, 28.2);
    assert.equal(r1.usage.contextUsageReliable, true);

    const t2Progress = [];
    const r2 = await session.sendTurn("turn 2", 10_000, {
      onProgress: (p) => t2Progress.push(p),
    });

    assert.equal(t2Progress.length, 4);
    // 1st progress: tool ACTIVE with 0 tokens -> usage MUST be null (no 0% flash)
    assert.equal(t2Progress[0].usage, null);
    // 2nd progress: duration-only agent_response ACTIVE with 0 tokens -> usage MUST be null (no 0% flash, no stale Turn 1 leak)
    assert.equal(t2Progress[1].usage, null);
    // 3rd progress: thinking-only partial tokens -> contextTokens=0, contextUsagePct=0, contextUsageReliable=false
    assert.ok(t2Progress[2].usage);
    assert.equal(t2Progress[2].usage.thinkingTokens, 260);
    assert.equal(t2Progress[2].usage.contextTokens, 0);
    assert.equal(t2Progress[2].usage.contextUsagePct, 0);
    assert.equal(t2Progress[2].usage.contextUsageReliable, false);
    // 4th progress: after PLANNER_RESPONSE written -> real single-step context 286,000 (28.6%, reliable=true)
    assert.ok(t2Progress[3].usage);
    assert.equal(t2Progress[3].usage.contextTokens, 286_000);
    assert.equal(t2Progress[3].usage.contextUsagePct, 28.6);
    assert.equal(t2Progress[3].usage.contextUsageReliable, true);

    // Final Turn 2 result also reports real single-step 286,000 (NOT cumulative 568,000)
    assert.equal(r2.usage.contextTokens, 286_000);
    assert.equal(r2.usage.contextUsagePct, 28.6);
    assert.equal(r2.usage.contextUsageReliable, true);
  } finally {
    await session.closeAndWait();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
