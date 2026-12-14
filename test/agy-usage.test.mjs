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
  readConversationTranscriptWorkLog,
  readTranscriptUsageByStep,
  resolveContextWindowMax,
} from "../src/agy-pool.mjs";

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
