import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AgySessionPool,
  AgyStreamSession,
  extractTurnUsage,
  hasEffectiveUsageTokens,
  resolveAgyIsolationArgs,
} from "../src/agy-pool.mjs";
import { ConversationLeaseError, ConversationLeaseGuard } from "../src/runtime/agy-isolation.mjs";
import { SessionPoolManager } from "../src/runtime/session-pool-manager.mjs";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_IDS,
  buildCapabilityMatrix,
  getProviderCapability,
  listProviderCapabilities,
  supportsCapability,
} from "../src/provider-adapter.mjs";

function writeMockAgyScript(dir, { delayMs = 80, failOnPrompt = "" } = {}) {
  const scriptPath = path.join(dir, "mock-agy.mjs");
  fs.writeFileSync(
    scriptPath,
    [
      '#!/usr/bin/env node',
      'import fs from "node:fs";',
      'const argv = process.argv.slice(2);',
      'const logFile = process.env.MOCK_AGY_LOG || "";',
      'if (logFile) fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv }) + "\\n");',
      'const resumeIdx = argv.indexOf("--resume");',
      'let convId = resumeIdx >= 0 && argv[resumeIdx + 1] ? argv[resumeIdx + 1] : `conv-${process.pid}`;',
      'process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId, model: "gemini-2.5-pro" }) + "\\n");',
      'let buf = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  let idx;',
      '  while ((idx = buf.indexOf("\\n")) >= 0) {',
      '    const line = buf.slice(0, idx).trim();',
      '    buf = buf.slice(idx + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    const text = msg.prompt || msg.message?.content || "";',
      '    setTimeout(() => {',
      `      if (${JSON.stringify(failOnPrompt)} && text.includes(${JSON.stringify(failOnPrompt)})) {`,
      '        process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: convId, status: "ERROR", error: "boom" } }) + "\\n");',
      '      } else {',
      '        process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS", response: `ok:${text}` } }) + "\\n");',
      '      }',
      `    }, ${delayMs});`,
      '  }',
      '});',
      '',
    ].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
  return scriptPath;
}

test("extractTurnUsage exposes all 5 token fields while preserving backward compatibility", () => {
  // Separate Anthropic/agy cache fields on result
  const sep = extractTurnUsage(
    {
      usage: {
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 120,
        thinking_tokens: 50,
      },
    },
    [],
    "claude-sonnet-4-5",
  );
  assert.equal(sep.inputTokens, 1000);
  assert.equal(sep.outputTokens, 200);
  assert.equal(sep.cacheReadTokens, 300);
  assert.equal(sep.cacheWriteTokens, 120);
  assert.equal(sep.cachedTokens, 420);
  assert.equal(sep.thinkingTokens, 50);
  assert.equal(sep.reasoningTokens, 50);
  assert.equal(sep.totalTokens, 1670);
  assert.equal(hasEffectiveUsageTokens(sep), true);

  // Generic cached_tokens + reasoning_tokens fallback
  const generic = extractTurnUsage(
    { usage: { input_tokens: 500, output_tokens: 100, cached_tokens: 250, reasoning_tokens: 40 } },
    [],
    "gpt-5",
  );
  assert.equal(generic.cacheReadTokens, 250);
  assert.equal(generic.cacheWriteTokens, 0);
  assert.equal(generic.cachedTokens, 250);
  assert.equal(generic.thinkingTokens, 40);
  assert.equal(generic.reasoningTokens, 40);

  // Step-only aggregation mixing separate and generic cache fields
  const fromSteps = extractTurnUsage(null, [
    { step_index: 0, usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 80, cache_creation_tokens: 30, thinking_tokens: 10 } },
    { step_index: 1, usage: { input_tokens: 50, output_tokens: 15, cached_tokens: 40, reasoning_tokens: 5 } },
  ]);
  assert.equal(fromSteps.inputTokens, 150);
  assert.equal(fromSteps.outputTokens, 35);
  assert.equal(fromSteps.cacheReadTokens, 120);
  assert.equal(fromSteps.cacheWriteTokens, 30);
  assert.equal(fromSteps.cachedTokens, 150);
  assert.equal(fromSteps.thinkingTokens, 15);
  assert.equal(fromSteps.reasoningTokens, 15);
  assert.equal(fromSteps.resultIsCumulative, false);
  assert.deepEqual(fromSteps.stepUsage, {
    inputTokens: 150,
    outputTokens: 35,
    reasoningTokens: 15,
    cacheWriteTokens: 30,
    cacheReadTokens: 120,
  });
  assert.equal(hasEffectiveUsageTokens({ cacheWriteTokens: 10 }), true);

  // Cumulative result preserves legacy fields while exposing resultIsCumulative & true stepUsage delta
  const cumulative = extractTurnUsage(
    {
      usage: {
        input_tokens: 344_403,
        output_tokens: 69_449,
        cache_read_tokens: 13_033_732,
        cache_creation_tokens: 5_000,
        thinking_tokens: 34_533,
      },
    },
    [
      {
        step_index: 195,
        usage: {
          input_tokens: 2_496,
          output_tokens: 3_284,
          cache_read_tokens: 276_397,
          cache_creation_tokens: 1_200,
          thinking_tokens: 420,
        },
      },
    ],
    "gemini-2.5-pro",
    { resultIsCumulative: true },
  );
  assert.equal(cumulative.resultIsCumulative, true);
  assert.equal(cumulative.inputTokens, 344_403);
  assert.equal(cumulative.outputTokens, 69_449);
  assert.equal(cumulative.cachedTokens, 13_038_732);
  assert.deepEqual(cumulative.stepUsage, {
    inputTokens: 2_496,
    outputTokens: 3_284,
    reasoningTokens: 420,
    cacheWriteTokens: 1_200,
    cacheReadTokens: 276_397,
  });

  // Zero-step cumulative result omits stepUsage while keeping resultIsCumulative=true
  const zeroStepCum = extractTurnUsage(
    { usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_tokens: 2_000_000 } },
    [],
    "gemini-2.5-pro",
  );
  assert.equal(zeroStepCum.resultIsCumulative, true);
  assert.equal(zeroStepCum.stepUsage, undefined);
});

test("resolveAgyIsolationArgs handles explicit no_server, env override, legacy fallback, and auto stub protection", () => {
  const prevEnv = process.env.WORKBENCH_AGY_ISOLATION;
  try {
    delete process.env.WORKBENCH_AGY_ISOLATION;

    // Auto mode skips --no-server for custom stub scripts (safe for mock unit tests)
    const stubRes = resolveAgyIsolationArgs({ agyBin: "/tmp/fake-dir/mock-agy.mjs", args: ["--model", "x"] });
    assert.equal(stubRes.effectiveMode, "shared");
    assert.equal(stubRes.args.includes("--no-server"), false);

    const tmpAgyRes = resolveAgyIsolationArgs({ agyBin: path.join(os.tmpdir(), "sub", "agy"), args: [] });
    assert.equal(tmpAgyRes.effectiveMode, "shared");
    assert.equal(tmpAgyRes.args.includes("--no-server"), false);

    // Auto mode attaches --no-server when verified agy >= 1.6.0
    const modernAuto = resolveAgyIsolationArgs({ agyBin: "agy", agyVersion: "1.6.2", args: ["--model", "m1"] });
    assert.equal(modernAuto.effectiveMode, "no_server");
    assert.deepEqual(modernAuto.args, ["--model", "m1", "--no-server"]);

    // Auto mode falls back to shared when agy < 1.6.0
    const oldAuto = resolveAgyIsolationArgs({ agyBin: "agy", agyVersion: "1.5.9", args: ["--model", "m1"] });
    assert.equal(oldAuto.effectiveMode, "shared");
    assert.equal(oldAuto.args.includes("--no-server"), false);

    // Explicit no_server attaches --no-server; old version or help without flag degrades safely
    const explicit = resolveAgyIsolationArgs({ isolationMode: "no_server", args: ["--effort", "low"] });
    assert.equal(explicit.effectiveMode, "no_server");
    assert.deepEqual(explicit.args, ["--effort", "low", "--no-server"]);

    const downgraded = resolveAgyIsolationArgs({
      isolationMode: "no_server",
      helpText: "Usage: agy [options]\n  --model <name>\n",
      args: ["--effort", "low"],
    });
    assert.equal(downgraded.effectiveMode, "shared");
    assert.equal(downgraded.fallbackUsed, true);
    assert.equal(downgraded.args.includes("--no-server"), false);

    // Env var WORKBENCH_AGY_ISOLATION=no_server works
    process.env.WORKBENCH_AGY_ISOLATION = "no_server";
    const envRes = resolveAgyIsolationArgs({ agyBin: "/tmp/mock-agy.mjs", args: [] });
    assert.equal(envRes.effectiveMode, "no_server");
    assert.deepEqual(envRes.args, ["--no-server"]);

    // AgyStreamSession passes resolved isolation flag to spawnFn
    let capturedArgs = null;
    const fakeSession = new AgyStreamSession({
      agyBin: "/tmp/mock-agy.mjs",
      isolationMode: "no_server",
      args: ["--model", "m1"],
      spawnFn: (_bin, fullArgs) => {
        capturedArgs = fullArgs;
        throw new Error("stop-after-capture");
      },
    });
    assert.equal(fakeSession.isolationMode, "no_server");
    assert.ok(capturedArgs.includes("--no-server"));
  } finally {
    if (prevEnv === undefined) delete process.env.WORKBENCH_AGY_ISOLATION;
    else process.env.WORKBENCH_AGY_ISOLATION = prevEnv;
  }
});

test("AgySessionPool serializes concurrent --resume on same conversationId, reuses warm session, and releases lease on failure", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-agy-iso-"));
  const logFile = path.join(dir, "spawns.jsonl");
  const prevLog = process.env.MOCK_AGY_LOG;
  process.env.MOCK_AGY_LOG = logFile;
  const mockBin = writeMockAgyScript(dir, { delayMs: 60, failOnPrompt: "FAIL_NOW" });
  const leaseGuard = new ConversationLeaseGuard();

  const pool = new AgySessionPool({
    agyBin: mockBin,
    cwd: dir,
    enableStandby: false,
    leaseGuard,
  });

  t.after(() => {
    pool.closeAll();
    if (prevLog === undefined) delete process.env.MOCK_AGY_LOG;
    else process.env.MOCK_AGY_LOG = prevLog;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Concurrent resumes on the SAME conversationId must serialize and reuse 1 spawned process
  const [r1, r2] = await Promise.all([
    pool.runMainTurn({ prompt: "first", resumeConversationId: "conv-same-1", timeoutMs: 5000 }),
    pool.runMainTurn({ prompt: "second", resumeConversationId: "conv-same-1", timeoutMs: 5000 }),
  ]);
  assert.equal(r1.result.response, "ok:first");
  assert.equal(r2.result.response, "ok:second");
  assert.equal(r1.warmHit, false);
  assert.equal(r2.warmHit, true, "second concurrent resume should hit warm session after lease wait");
  const spawnLines = fs.readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(spawnLines.length, 1, "must not spawn duplicate --resume processes");
  assert.equal(leaseGuard.getStats().activeCount, 0);

  // Lease is released even when the turn fails
  await assert.rejects(
    () => pool.runMainTurn({ prompt: "FAIL_NOW", resumeConversationId: "conv-same-1", timeoutMs: 5000 }),
    /boom/,
  );
  assert.equal(leaseGuard.getStats().activeCount, 0);

  // failOnLeaseConflict mode rejects immediately when an external lease is active
  const strictPool = new AgySessionPool({
    agyBin: mockBin,
    cwd: dir,
    enableStandby: false,
    leaseGuard,
    failOnLeaseConflict: true,
  });
  const extLease = leaseGuard.acquire("conv-locked", { ownerId: "external-runner" });
  try {
    await assert.rejects(
      () => strictPool.runMainTurn({ prompt: "blocked", resumeConversationId: "conv-locked" }),
      (err) => err instanceof ConversationLeaseError && err.code === "CONVERSATION_LEASE_CONFLICT",
    );
  } finally {
    extLease.release();
    strictPool.closeAll();
  }
});

test("SessionPoolManager guards concurrent --resume with ConversationLeaseGuard to avoid duplicate cold spawns", async (t) => {
  const leaseGuard = new ConversationLeaseGuard();
  let spawnCount = 0;

  const createFakeSession = (provider, id) => {
    let resolveExit;
    const exitPromise = new Promise((r) => { resolveExit = r; });
    return {
      id,
      provider,
      alive: true,
      ready: true,
      used: false,
      conversationId: "",
      hasPendingTurn: false,
      supportsPersistent: true,
      _closedByCaller: false,
      _exitPromise: exitPromise,
      close() {
        this.alive = false;
        this._closedByCaller = true;
        resolveExit();
      },
      crash() {
        this.alive = false;
        resolveExit();
      },
    };
  };

  const pool = new SessionPoolManager({
    maxWarmSessions: 4,
    maxTotalProcesses: 6,
    sweepIntervalMs: 0,
    leaseGuard,
    defaultFactory: async ({ provider }) => {
      spawnCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return createFakeSession(provider, `s-${spawnCount}`);
    },
  });
  t.after(() => pool.shutdown());

  const profile = { provider: "agy", cwd: "/tmp/ws-lease", model: "gemini-2.5-pro" };
  const acq1 = await pool.acquire({ provider: "agy", profile, resumeConversationId: "conv-lease-1" });
  assert.equal(acq1.hitType, "cold");
  assert.equal(spawnCount, 1);

  // Start second concurrent acquire for the SAME conversationId while acq1 is checked out
  const acq2Promise = pool.acquire({ provider: "agy", profile, resumeConversationId: "conv-lease-1" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount, 1, "must wait on lease instead of cold-spawning a duplicate");

  // Release acq1 back to warm pool -> acq2 wakes immediately and gets warm hit
  acq1.session.used = true;
  acq1.session.conversationId = "conv-lease-1";
  pool.release(acq1.session, { conversationId: "conv-lease-1", profileKey: acq1.profileKey, reusable: true });

  const acq2 = await acq2Promise;
  assert.equal(acq2.hitType, "warm");
  assert.equal(acq2.session, acq1.session);
  assert.equal(spawnCount, 1);

  // Crashing a checked-out session releases the lease so subsequent acquires never deadlock
  acq2.session.crash();
  await new Promise((r) => setImmediate(r));
  assert.equal(leaseGuard.getStats().activeCount, 0);

  const acq3 = await pool.acquire({ provider: "agy", profile, resumeConversationId: "conv-lease-1" });
  assert.equal(acq3.hitType, "cold");
  assert.equal(spawnCount, 2);
  pool.release(acq3.session, { conversationId: "conv-lease-1", profileKey: acq3.profileKey, reusable: false });
  assert.equal(leaseGuard.getStats().activeCount, 0);

  // failOnLeaseConflict throws immediately when lease is held externally
  const strictPool = new SessionPoolManager({
    sweepIntervalMs: 0,
    leaseGuard,
    failOnLeaseConflict: true,
    defaultFactory: async ({ provider }) => createFakeSession(provider, "never"),
  });
  const ext = leaseGuard.acquire("agy:conv-ext", { ownerId: "other" });
  try {
    await assert.rejects(
      () => strictPool.acquire({ provider: "agy", profile, resumeConversationId: "conv-ext" }),
      (err) => err instanceof ConversationLeaseError,
    );
  } finally {
    ext.release();
    await strictPool.shutdown();
  }
});

test("provider-adapter re-exports declarative provider capability helpers", () => {
  assert.deepEqual(PROVIDER_IDS, ["agy", "claude", "codex"]);
  assert.equal(PROVIDER_CAPABILITIES.agy.concurrency.supportsNoServer, true);
  assert.equal(getProviderCapability("codex")?.transport.primaryProtocol, "app-server-jsonrpc");
  assert.equal(getProviderCapability("unknown"), null);
  assert.equal(listProviderCapabilities().length, 3);
  assert.equal(supportsCapability("agy", "noServer"), true);
  assert.equal(supportsCapability("claude", "noServer"), false);
  const matrix = buildCapabilityMatrix();
  assert.equal(matrix.providers.length, 3);
  assert.ok(matrix.rows.some((r) => r.key === "noServer" && r.values.agy === true && r.values.claude === false));
});
