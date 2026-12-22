import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRunner } from "../src/agent-runner.mjs";
import {
  AgySessionPool,
  AgyStreamSession,
  extractAgyResultMeta,
  readConversationTranscriptWorkLog,
  readTranscriptFinalResponse,
  readTranscriptThinkingByStep,
} from "../src/agy-pool.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("AgentRunner defaults printTimeout to 0s without swallowing explicit falsy-like values", () => {
  const dir = makeTempDir("workbench-print-timeout-default-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const common = { stateFile, useWarmPool: false, logger: { log() {}, warn() {}, error() {} } };

    const defaultRunner = new AgentRunner(common);
    assert.equal(defaultRunner.printTimeout, "0s");
    assert.deepEqual(defaultRunner._buildSharedMainFlags().slice(0, 2), ["--print-timeout", "0s"]);

    const emptyRunner = new AgentRunner({ ...common, printTimeout: "" });
    assert.equal(emptyRunner.printTimeout, "0s");
    assert.deepEqual(emptyRunner._buildSharedMainFlags().slice(0, 2), ["--print-timeout", "0s"]);

    const nullRunner = new AgentRunner({ ...common, printTimeout: null });
    assert.equal(nullRunner.printTimeout, "0s");

    const numericZeroRunner = new AgentRunner({ ...common, printTimeout: 0 });
    assert.equal(numericZeroRunner.printTimeout, "0");
    assert.deepEqual(numericZeroRunner._buildSharedMainFlags().slice(0, 2), ["--print-timeout", "0"]);

    const explicitRunner = new AgentRunner({ ...common, printTimeout: "90s" });
    assert.equal(explicitRunner.printTimeout, "90s");
    assert.deepEqual(explicitRunner._buildSharedMainFlags().slice(0, 2), ["--print-timeout", "90s"]);

    const extraArgOverrideRunner = new AgentRunner({
      ...common,
      printTimeout: "0s",
      extraArgs: ["--print-timeout=45s", "--dangerously-skip-permissions"],
    });
    const overrideFlags = extraArgOverrideRunner._buildSharedMainFlags();
    assert.equal(overrideFlags.filter((f) => f === "--print-timeout" || f.startsWith("--print-timeout=")).length, 1);
    assert.ok(overrideFlags.includes("--print-timeout=45s"));

    const exampleCfg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "config.example.json"), "utf8"),
    );
    assert.equal(exampleCfg.agent?.printTimeout, "0s");
    assert.equal(exampleCfg.agent?.processTimeoutMs, 0);
    assert.equal(exampleCfg.agent?.idleTimeoutMs, 600000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner defaults processTimeoutMs=0 and idleTimeoutMs=600000 without swallowing explicit 0", async () => {
  const dir = makeTempDir("workbench-idle-timeout-default-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const common = { stateFile, useWarmPool: false, logger: { log() {}, warn() {}, error() {} } };

    const defRunner = new AgentRunner(common);
    assert.equal(defRunner.processTimeoutMs, 0);
    assert.equal(defRunner.idleTimeoutMs, 10 * 60 * 1000);

    const explicitZeroRunner = new AgentRunner({ ...common, processTimeoutMs: 0, idleTimeoutMs: 0 });
    assert.equal(explicitZeroRunner.processTimeoutMs, 0);
    assert.equal(explicitZeroRunner.idleTimeoutMs, 0);

    const stringZeroRunner = new AgentRunner({ ...common, processTimeoutMs: "0", idleTimeoutMs: "0" });
    assert.equal(stringZeroRunner.processTimeoutMs, 0);
    assert.equal(stringZeroRunner.idleTimeoutMs, 0);

    const invalidFallbackRunner = new AgentRunner({
      ...common,
      processTimeoutMs: "",
      idleTimeoutMs: null,
    });
    assert.equal(invalidFallbackRunner.processTimeoutMs, 0);
    assert.equal(invalidFallbackRunner.idleTimeoutMs, 10 * 60 * 1000);

    const negativeFallbackRunner = new AgentRunner({
      ...common,
      processTimeoutMs: -100,
      idleTimeoutMs: -50,
    });
    assert.equal(negativeFallbackRunner.processTimeoutMs, 0);
    assert.equal(negativeFallbackRunner.idleTimeoutMs, 10 * 60 * 1000);

    const customRunner = new AgentRunner({ ...common, processTimeoutMs: 45000, idleTimeoutMs: "120000" });
    assert.equal(customRunner.processTimeoutMs, 45000);
    assert.equal(customRunner.idleTimeoutMs, 120000);

    // Verify pool.runMainTurn receives timeoutMs=0 and idleTimeoutMs passthrough
    const mainTurnCalls = [];
    const mockPool = {
      runMainTurn: async (params) => {
        mainTurnCalls.push(params);
        return {
          result: { conversation_id: "conv-pass-1", status: "SUCCESS", response: "ok", workLog: [] },
          warmHit: true,
        };
      },
      dropWarmSession() {},
      closeAll() {},
    };
    const poolRunner = new AgentRunner({
      stateFile,
      useWarmPool: true,
      pool: mockPool,
      processTimeoutMs: 0,
      idleTimeoutMs: 250000,
      conversationRouting: { mode: "always-new", cleanupRouterConversations: false },
      logger: { log() {}, warn() {}, error() {} },
    });
    await poolRunner.handleMessage({
      sessionId: "0_pass",
      chatType: "dm",
      senderName: "测试",
      text: "hello",
      cleanText: "hello",
      allIds: ["m1"],
    });
    assert.equal(mainTurnCalls.length, 1);
    assert.equal(mainTurnCalls[0].timeoutMs, 0);
    assert.equal(mainTurnCalls[0].idleTimeoutMs, 250000);

    const disabledIdleRunner = new AgentRunner({
      stateFile,
      useWarmPool: true,
      pool: mockPool,
      processTimeoutMs: 0,
      idleTimeoutMs: 0,
      conversationRouting: { mode: "always-new", cleanupRouterConversations: false },
      logger: { log() {}, warn() {}, error() {} },
    });
    await disabledIdleRunner.handleMessage({
      sessionId: "0_pass2",
      chatType: "dm",
      senderName: "测试",
      text: "hello 2",
      cleanText: "hello 2",
      allIds: ["m2"],
    });
    assert.equal(mainTurnCalls.length, 2);
    assert.equal(mainTurnCalls[1].timeoutMs, 0);
    assert.equal(mainTurnCalls[1].idleTimeoutMs, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgySessionPool.runMainTurn disables total timeout when timeoutMs=0 and enforces idleTimeoutMs watchdog", async () => {
  const dir = makeTempDir("workbench-pool-idle-watchdog-");
  const mockAgyScript = path.join(dir, "mock-agy-watchdog.mjs");
  fs.writeFileSync(
    mockAgyScript,
    `import readline from "node:readline";
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-watchdog-1" }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg = {};
  try { msg = JSON.parse(line); } catch {}
  const content = String(msg.message?.content || msg.content || "");
  if (content.includes("slow-with-progress")) {
    let step = 1;
    const tick = setInterval(() => {
      process.stdout.write(JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: step,
          step_type: "tool",
          tool_name: "read_file",
          state: "DONE",
          tool_info: { name: "read_file", parameters: { Path: "/tmp/file-" + step + ".txt" }, output: "ok" },
        },
      }) + "\\n");
      step++;
      if (step > 4) {
        clearInterval(tick);
        process.stdout.write(JSON.stringify({
          event: "result",
          result: {
            conversation_id: "conv-watchdog-1",
            status: "SUCCESS",
            response: "completed after slow steps",
          },
        }) + "\\n");
      }
    }, 75);
    return;
  }
  if (content.includes("stall-after-step")) {
    process.stdout.write(JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        step_type: "tool",
        tool_name: "run_command",
        state: "ACTIVE",
        tool_info: { name: "run_command", parameters: { CommandLine: "gh pr diff 42" } },
      },
    }) + "\\n");
    return;
  }
  if (content.includes("silent-but-finishes")) {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-watchdog-1",
          status: "SUCCESS",
          response: "finished without idle timeout",
        },
      }) + "\\n");
    }, 220);
  }
});
`,
    "utf8",
  );

  const pool = new AgySessionPool({
    agyBin: process.execPath,
    cwd: dir,
    mainBaseArgs: [mockAgyScript],
    enableStandby: false,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Total runtime (~300ms+) exceeds idleTimeoutMs (180ms), but step_update resets watchdog -> succeeds!
    const okRes = await pool.runMainTurn({
      prompt: "slow-with-progress",
      timeoutMs: 0,
      idleTimeoutMs: 180,
    });
    assert.equal(okRes.result.response, "completed after slow steps");
    assert.equal(okRes.result.workLog.length, 4);

    // 2. Stalled after 1 tool step -> idleTimeoutMs (160ms) fires, preserving workLog, timedOut, conversationId
    await assert.rejects(
      () =>
        pool.runMainTurn({
          prompt: "stall-after-step",
          timeoutMs: 0,
          idleTimeoutMs: 160,
        }),
      (err) => {
        assert.equal(err.timedOut, true);
        assert.equal(err.conversationId, "conv-watchdog-1");
        assert.match(err.message, /无任何步骤进展/);
        assert.ok(Array.isArray(err.workLog) && err.workLog.length === 1);
        assert.equal(err.workLog[0].toolName, "run_command");
        return true;
      },
    );

    // 3. idleTimeoutMs=0 disables watchdog -> silent 220ms turn completes cleanly
    const noWatchdogRes = await pool.runMainTurn({
      prompt: "silent-but-finishes",
      timeoutMs: 0,
      idleTimeoutMs: 0,
    });
    assert.equal(noWatchdogRes.result.response, "finished without idle timeout");
  } finally {
    pool.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner skips fresh-conversation retry when resumed turn times out, but still retries non-timeout resume failures", async () => {
  const dir = makeTempDir("workbench-resume-timeout-noretry-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const calls = [];
    const dropped = [];
    let mode = "timeout";

    const mockPool = {
      runMainTurn: async (params) => {
        calls.push(params);
        if (mode === "timeout") {
          const err = new Error("agy stream-json 连续 10 分钟 无任何步骤进展，已自动超时断开");
          err.timedOut = true;
          err.workLog = [{ id: "tool_1_read_file", kind: "tool", toolName: "read_file", target: "a.mjs", state: "done" }];
          throw err;
        }
        if (params.resumeConversationId) {
          throw new Error("conversation not found");
        }
        return {
          result: { conversation_id: "conv-fresh-2", status: "SUCCESS", response: "recovered fresh", workLog: [] },
          warmHit: false,
        };
      },
      dropWarmSession(cid) {
        dropped.push(cid);
      },
      closeAll() {},
    };

    const runner = new AgentRunner({
      stateFile,
      useWarmPool: true,
      pool: mockPool,
      conversationRouting: { mode: "always-reuse", cleanupRouterConversations: false },
      logger: { log() {}, warn() {}, error() {} },
    });

    runner.store.recordTurn({
      sessionId: "0_resume_user",
      conversationId: "conv-existing-1",
      topicSummary: "MR review",
      senderName: "Alice",
      userText: "帮看下 MR",
      assistantText: "好的",
      incomingMsgIds: ["m0"],
    });

    // 1. Timeout on resumed turn -> MUST NOT retry with fresh conversation, MUST preserve workLog & store entry
    await assert.rejects(
      () =>
        runner.handleMessage({
          sessionId: "0_resume_user",
          chatType: "dm",
          senderName: "Alice",
          text: "再看下新提交",
          cleanText: "再看下新提交",
          allIds: ["m1"],
        }),
      (err) => {
        assert.equal(err.timedOut, true);
        assert.equal(err.workLog?.length, 1);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].resumeConversationId, "conv-existing-1");
    assert.deepEqual(dropped, ["conv-existing-1"]);
    const remaining = runner.store.getActiveCandidates("0_resume_user", { idleTimeoutMs: 0, maxTurnsPerConversation: 0 });
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].conversationId, "conv-existing-1");

    // 2. Non-timeout failure on resumed turn -> still retries with a fresh conversation
    mode = "corrupt_resume";
    const ok = await runner.handleMessage({
      sessionId: "0_resume_user",
      chatType: "dm",
      senderName: "Alice",
      text: "继续看下",
      cleanText: "继续看下",
      allIds: ["m2"],
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[1].resumeConversationId, "conv-existing-1");
    assert.equal(calls[2].resumeConversationId, null);
    assert.equal(ok.replyText, "recovered fresh");
    assert.equal(ok.decision.action, "new");
    assert.match(ok.decision.reason, /resume_retry_new/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractAgyResultMeta recognizes finished_reason timeouts and preserves stopReason compatibility", () => {
  assert.deepEqual(
    extractAgyResultMeta({ status: "SUCCESS", response: "", finished_reason: "print_timeout" }),
    { status: "SUCCESS", stopReason: "print_timeout", timedOut: true },
  );

  assert.deepEqual(
    extractAgyResultMeta({ status: "SUCCESS", response: "", finished_reason: "TURN_TIMEOUT" }),
    { status: "SUCCESS", stopReason: "TURN_TIMEOUT", timedOut: true },
  );

  assert.deepEqual(
    extractAgyResultMeta({ status: "SUCCESS", response: "", finish_reason: "timeout" }),
    { status: "SUCCESS", stopReason: "timeout", timedOut: true },
  );

  assert.deepEqual(
    extractAgyResultMeta({ status: "SUCCESS", response: "", stop_reason: "print_timeout" }),
    { status: "SUCCESS", stopReason: "print_timeout", timedOut: true },
  );

  assert.deepEqual(
    extractAgyResultMeta({ status: "SUCCESS", response: "partial", finished_reason: "max_tokens" }),
    { status: "SUCCESS", stopReason: "max_tokens", timedOut: false },
  );

  assert.deepEqual(
    extractAgyResultMeta({ status: "SUCCESS", response: "ok", stop_reason: "end_turn" }),
    { status: "SUCCESS", stopReason: "end_turn", timedOut: false },
  );

  // Free-form `reason` mentioning timeout should not falsely trigger timedOut
  assert.deepEqual(
    extractAgyResultMeta({ status: "SUCCESS", response: "ok", reason: "discussed timeout settings" }),
    { status: "SUCCESS", stopReason: "discussed timeout settings", timedOut: false },
  );
});

test("AgyStreamSession rejects finished_reason=print_timeout (and *timeout*) and exposes finished_reason in _meta.stopReason", async () => {
  const dir = makeTempDir("workbench-agy-stream-timeout-");
  const mockAgyScript = path.join(dir, "mock-agy.mjs");
  fs.writeFileSync(
    mockAgyScript,
    `import readline from "node:readline";
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-stream-1" }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg = {};
  try { msg = JSON.parse(line); } catch {}
  const content = String(msg.message?.content || msg.content || "");
  if (content.includes("trigger-print-timeout")) {
    process.stdout.write(JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-stream-1",
        status: "SUCCESS",
        response: "",
        duration_seconds: 240,
        num_turns: 0,
        finished_reason: "print_timeout",
      },
    }) + "\\n");
    return;
  }
  if (content.includes("trigger-custom-timeout")) {
    process.stdout.write(JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-stream-1",
        status: "SUCCESS",
        response: "",
        finished_reason: "step_timeout",
      },
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv-stream-1",
      status: "SUCCESS",
      response: "partial text",
      finished_reason: "max_tokens",
    },
  }) + "\\n");
});
`,
    "utf8",
  );

  const session = new AgyStreamSession({
    agyBin: process.execPath,
    args: [mockAgyScript],
    cwd: dir,
    initTimeoutMs: 5000,
  });

  try {
    await session.readyPromise;

    await assert.rejects(
      () => session.sendTurn("trigger-print-timeout", 5000),
      (err) => {
        assert.equal(err.timedOut, true);
        assert.equal(err.streamError, true);
        assert.equal(err.stopReason, "print_timeout");
        assert.equal(err.resultStatus, "SUCCESS");
        assert.match(err.message, /timed out.*print_timeout/i);
        return true;
      },
    );

    await assert.rejects(
      () => session.sendTurn("trigger-custom-timeout", 5000),
      (err) => {
        assert.equal(err.timedOut, true);
        assert.equal(err.stopReason, "step_timeout");
        return true;
      },
    );

    const okRes = await session.sendTurn("normal-max-tokens", 5000);
    assert.equal(okRes.response, "partial text");
    assert.equal(okRes._meta.stopReason, "max_tokens");
    assert.equal(okRes._meta.timedOut, false);
    assert.equal(okRes._meta.status, "SUCCESS");

    const pool = new AgySessionPool({
      agyBin: process.execPath,
      cwd: dir,
      mainBaseArgs: [mockAgyScript],
      enableStandby: false,
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      await assert.rejects(
        () => pool.runMainTurn({ prompt: "trigger-print-timeout", timeoutMs: 5000 }),
        (err) => {
          assert.equal(err.timedOut, true);
          assert.equal(err.stopReason, "print_timeout");
          return true;
        },
      );
      assert.equal(pool.warmSessions.size, 0);
    } finally {
      pool.closeAll();
    }
  } finally {
    await session.closeAndWait(1000);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner non-pool path rejects finished_reason=print_timeout instead of silently returning NO_REPLY", async () => {
  const dir = makeTempDir("workbench-runner-timeout-nonpool-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const capturedArgs = [];
    const runner = new AgentRunner({
      stateFile,
      useWarmPool: false,
      conversationRouting: { mode: "always-new", cleanupRouterConversations: false },
      pinnedGroupTriage: { enabled: true, timeout: "20s", processTimeoutMs: 5000 },
      logger: { log() {}, warn() {}, error() {} },
      execAgy: async (args) => {
        capturedArgs.push(args);
        return {
          code: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-nonpool-1",
            status: "SUCCESS",
            response: "",
            finished_reason: "print_timeout",
          }),
          stderr: "",
        };
      },
    });

    await assert.rejects(
      () =>
        runner.handleMessage({
          sessionId: "0_user1",
          chatType: "dm",
          senderName: "测试",
          text: "帮我查一下这个 MR",
          cleanText: "帮我查一下这个 MR",
          allIds: ["m1"],
        }),
      (err) => {
        assert.equal(err.timedOut, true);
        assert.equal(err.stopReason, "print_timeout");
        assert.match(err.message, /timed out.*print_timeout/i);
        return true;
      },
    );

    const ptIdx = capturedArgs[0].indexOf("--print-timeout");
    assert.ok(ptIdx >= 0);
    assert.equal(capturedArgs[0][ptIdx + 1], "0s");

    await assert.rejects(
      () =>
        runner.triagePinnedGroupMessage({
          sessionId: "4_grp1",
          chatType: "group",
          senderName: "测试",
          text: "看下 !123",
          cleanText: "看下 !123",
        }),
      (err) => {
        assert.equal(err.timedOut, true);
        assert.equal(err.stopReason, "print_timeout");
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("AgySessionPool protects in-flight turns from _sweepIdle/_evictOverflow and rotates router proactively", async () => {
  const dir = makeTempDir("workbench-pool-protect-rotate-");
  const mockAgyScript = path.join(dir, "mock-agy-pool-opt.mjs");
  fs.writeFileSync(
    mockAgyScript,
    `import readline from "node:readline";
const resumeIdx = process.argv.indexOf("--resume");
const cid = (resumeIdx >= 0 && process.argv[resumeIdx + 1]) ? process.argv[resumeIdx + 1] : ("conv-" + process.pid + "-" + Math.random().toString(36).slice(2, 7));
process.stdout.write(JSON.stringify({ event: "init", conversation_id: cid }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg = {};
  try { msg = JSON.parse(line); } catch {}
  const content = String(msg.message?.content || "");
  if (content.includes("hold-open")) {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        event: "result",
        result: { conversation_id: cid, status: "SUCCESS", response: "held-ok:" + cid },
      }) + "\\n");
    }, 320);
    return;
  }
  if (content.includes("split-utf8")) {
    const raw = Buffer.from(JSON.stringify({
      event: "result",
      result: { conversation_id: cid, status: "SUCCESS", response: "中文多字节字符完整无损🚀" },
    }) + "\\n", "utf8");
    let pos = 0;
    const sendNext = () => {
      if (pos >= raw.length) return;
      const slice = raw.subarray(pos, pos + 2);
      pos += 2;
      process.stdout.write(slice);
      setTimeout(sendNext, 1);
    };
    sendNext();
    return;
  }
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: cid, status: "SUCCESS", response: "ok:" + content.slice(0, 20) },
  }) + "\\n");
});
`,
    "utf8",
  );

  const cleanedIds = [];
  const pool = new AgySessionPool({
    agyBin: process.execPath,
    cwd: dir,
    mainBaseArgs: [mockAgyScript],
    routerBaseArgs: [mockAgyScript],
    routerCwd: dir,
    maxWarmSessions: 1,
    warmIdleTtlMs: 50,
    enableStandby: false,
    routerMaxTurns: 2,
    cleanupConversation: (cid) => cleanedIds.push(cid),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const first = await pool.runMainTurn({ prompt: "seed-1", timeoutMs: 5000 });
    const cid1 = first.result.conversation_id;
    assert.equal(pool.warmSessions.size, 1);

    const heldPromise = pool.runMainTurn({ prompt: "hold-open", resumeConversationId: cid1, timeoutMs: 5000 });
    const entry1 = pool.warmSessions.get(cid1);
    entry1.lastUsedAt = Date.now() - 60_000;
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(entry1.session.hasPendingTurn, true);

    pool._sweepIdle();
    assert.equal(pool.warmSessions.has(cid1), true);
    assert.equal(entry1.session.alive, true);

    const second = await pool.runMainTurn({ prompt: "split-utf8", timeoutMs: 5000 });
    assert.equal(second.result.response, "中文多字节字符完整无损🚀");

    // Concurrent same-cid turn while cid1 is still in-flight must NOT kill cid1 and must close its extra process cleanly
    const extraSameCid = await pool.runMainTurn({ prompt: "extra-same-cid", resumeConversationId: cid1, timeoutMs: 5000 });
    assert.match(extraSameCid.result.response, /^ok:extra-same-cid/);
    assert.equal(entry1.session.hasPendingTurn, true);
    assert.equal(pool.warmSessions.get(cid1)?.session, entry1.session);

    const heldRes = await heldPromise;
    assert.match(heldRes.result.response, /^held-ok:/);

    const r1 = await pool.runRouterTurn("route-1", 5000);
    assert.equal(r1.warmHit, false);
    const r2 = await pool.runRouterTurn("route-2", 5000);
    assert.equal(r2.warmHit, true);
    assert.ok(pool.routerSession, "proactive replacement router session should be pre-spawned");
    await pool.routerSession.readyPromise;
    assert.equal(cleanedIds.length, 1);

    const r3 = await pool.runRouterTurn("route-3", 5000);
    assert.equal(r3.warmHit, true, "turn after maxTurns rotation should get a 0ms warm hit");
    assert.notEqual(r3.result.conversation_id, r1.result.conversation_id);
  } finally {
    pool.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readTranscriptThinkingByStep incremental readerState and readTranscriptFinalResponse >64KB tail read", () => {
  const dir = makeTempDir("workbench-transcript-inc-");
  try {
    const cid = "conv-inc-1";
    const logDir = path.join(dir, cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const filePath = path.join(logDir, "transcript.jsonl");

    const padding = "x".repeat(4000);
    const initialLines = [];
    for (let i = 1; i <= 20; i++) {
      initialLines.push(JSON.stringify({ step_index: i, type: "GENERIC", content: padding }));
    }
    initialLines.push(
      JSON.stringify({ step_index: 21, type: "PLANNER_RESPONSE", thinking: "第一阶段推理分析", model: "m1" }),
    );
    fs.writeFileSync(filePath, initialLines.join("\n") + "\n", "utf8");

    const readerState = {
      conversationId: "",
      filePath: "",
      ino: 0,
      byteOffset: 0,
      remainder: "",
      decoder: null,
      entries: new Map(),
    };

    const map1 = readTranscriptThinkingByStep(cid, { brainDirs: [dir], readerState });
    assert.equal(map1.size, 1);
    assert.equal(map1.get(21)?.thinking, "第一阶段推理分析");
    const offsetAfterFirst = readerState.byteOffset;
    assert.ok(offsetAfterFirst > 80_000);

    fs.appendFileSync(
      filePath,
      JSON.stringify({ step_index: 22, type: "PLANNER_RESPONSE", thinking: "第二阶段验证推理", content: "最终结论：已修复完成" }) + "\n",
      "utf8",
    );

    const map2 = readTranscriptThinkingByStep(cid, { brainDirs: [dir], readerState });
    assert.equal(map2.size, 2);
    assert.equal(map2.get(21)?.thinking, "第一阶段推理分析");
    assert.equal(map2.get(22)?.thinking, "第二阶段验证推理");
    assert.ok(readerState.byteOffset > offsetAfterFirst);

    const recovered = readTranscriptFinalResponse(cid, { minStepIndex: 20, brainDirs: [dir] });
    assert.equal(recovered, "最终结论：已修复完成");
    const ignoredOld = readTranscriptFinalResponse(cid, { minStepIndex: 25, brainDirs: [dir] });
    assert.equal(ignoredOld, "");

    // Same-size in-place rewrite with updated mtimeMs must invalidate readerState cache
    const rewrittenContent = fs.readFileSync(filePath, "utf8").replace("第二阶段验证推理", "第三阶段覆写推理");
    assert.equal(Buffer.byteLength(rewrittenContent, "utf8"), readerState.byteOffset);
    fs.writeFileSync(filePath, rewrittenContent, "utf8");
    const bumpedTime = new Date(Date.now() + 5000);
    fs.utimesSync(filePath, bumpedTime, bumpedTime);
    const map3 = readTranscriptThinkingByStep(cid, { brainDirs: [dir], readerState });
    assert.equal(map3.get(22)?.thinking, "第三阶段覆写推理");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("truncated transcript.jsonl never leaks partial content and falls back to transcript_full.jsonl", () => {
  const dir = makeTempDir("workbench-transcript-truncated-");
  try {
    const cid = "conv-trunc-1";
    const logDir = path.join(dir, cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const compactPath = path.join(logDir, "transcript.jsonl");
    const fullPath = path.join(logDir, "transcript_full.jsonl");

    const fullBlock = `已完成全部修复。\n${"详情段落。".repeat(8000)}\n\`\`\`group-actions\n[{"type":"handoff","target":"研发"}]\n\`\`\``;
    const truncatedByField = `已完成全部修复。\n${"截断前".repeat(100)}\n<truncated 24576 bytes>\n[{"type":"handoff","target":"研发"}]\n\`\`\``;
    const truncatedByMarkerOnly = `正文前半\n<truncated 4096 bytes>\n结尾JSON`;

    fs.writeFileSync(
      compactPath,
      [
        JSON.stringify({
          step_index: 5,
          type: "PLANNER_RESPONSE",
          thinking: "步骤5完整思考",
          content: truncatedByField,
          truncated_fields: ["content"],
        }),
        JSON.stringify({
          step_index: 6,
          type: "PLANNER_RESPONSE",
          thinking: "步骤6完整思考",
          content: truncatedByMarkerOnly,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const readerState = {
      conversationId: "",
      filePath: "",
      ino: 0,
      mtimeMs: 0,
      byteOffset: 0,
      remainder: "",
      decoder: null,
      entries: new Map(),
      responseEntries: new Map(),
    };

    // 1) Without transcript_full.jsonl: thinking is preserved, truncated content is NEVER stored or returned
    const thinkMap = readTranscriptThinkingByStep(cid, { brainDirs: [dir], readerState });
    assert.equal(thinkMap.get(5)?.thinking, "步骤5完整思考");
    assert.equal(thinkMap.get(6)?.thinking, "步骤6完整思考");
    assert.equal(readerState.responseEntries.get(5)?.truncated, true);
    assert.equal(readerState.responseEntries.get(5)?.content, "");
    assert.equal(readerState.responseEntries.get(6)?.truncated, true);
    assert.equal(readerState.responseEntries.get(6)?.content, "");
    assert.equal(readTranscriptFinalResponse(cid, { minStepIndex: 0, brainDirs: [dir] }), "");

    // Verify _mergeTranscriptResponse does NOT push truncated text into deltaAcc when full transcript is absent
    const fakeAccMissing = {
      calls: [],
      markBlockBoundary() {},
      setSnapshotText(text, opts) {
        this.calls.push({ text, opts });
      },
    };
    const fakeSession = Object.create(AgyStreamSession.prototype);
    fakeSession.conversationId = cid;
    fakeSession.brainDirs = [dir];
    fakeSession._transcriptReader = readerState;

    fakeSession._mergeTranscriptResponse({ minStepIndex: 0, preTurnMaxStepIndex: -1, deltaAcc: fakeAccMissing }, 5);
    assert.equal(fakeAccMissing.calls.length, 0);

    // 2) Add transcript_full.jsonl (with >64KB step 5 and complete step 6): both merge & final response recover cleanly
    const fullStep6 = "完整步骤6内容\n```group-actions\n[{\"type\":\"register_resource\",\"title\":\"ok\"}]\n```";
    fs.writeFileSync(
      fullPath,
      [
        JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", thinking: "步骤5完整思考", content: fullBlock }),
        JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", thinking: "步骤6完整思考", content: fullStep6 }),
      ].join("\n") + "\n",
      "utf8",
    );

    const fakeAccRecovered = {
      calls: [],
      markBlockBoundary() {},
      setSnapshotText(text, opts) {
        this.calls.push({ text, opts });
      },
    };
    fakeSession._mergeTranscriptResponse({ minStepIndex: 0, preTurnMaxStepIndex: -1, deltaAcc: fakeAccRecovered }, 5);
    assert.equal(fakeAccRecovered.calls.length, 1);
    assert.equal(fakeAccRecovered.calls[0].text, fullBlock);
    assert.equal(fakeAccRecovered.calls[0].opts.blockId, "step_5");

    // Missing step in compact transcript (step 7 exists only in transcript_full.jsonl) recovers too
    const fullStep7 = "仅在full中的步骤7完整内容";
    fs.appendFileSync(
      fullPath,
      JSON.stringify({ step_index: 7, type: "PLANNER_RESPONSE", content: fullStep7 }) + "\n",
      "utf8",
    );
    const fakeAccMissingCompact = {
      calls: [],
      markBlockBoundary() {},
      setSnapshotText(text, opts) {
        this.calls.push({ text, opts });
      },
    };
    fakeSession._mergeTranscriptResponse({ minStepIndex: 0, preTurnMaxStepIndex: -1, deltaAcc: fakeAccMissingCompact }, 7);
    assert.equal(fakeAccMissingCompact.calls.length, 1);
    assert.equal(fakeAccMissingCompact.calls[0].text, fullStep7);
    assert.equal(fakeAccMissingCompact.calls[0].opts.blockId, "step_7");

    // readTranscriptFinalResponse recovers step 6 even when full transcript last row is step 7 (step-index match fallback)
    assert.equal(readTranscriptFinalResponse(cid, { minStepIndex: 0, brainDirs: [dir] }), fullStep6);

    // When compact transcript's last row is >64KB step 5 (truncated), full transcript last row (step 5) recovers cleanly
    const cid2 = "conv-trunc-2";
    const logDir2 = path.join(dir, cid2, ".system_generated", "logs");
    fs.mkdirSync(logDir2, { recursive: true });
    fs.writeFileSync(
      path.join(logDir2, "transcript.jsonl"),
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        content: truncatedByField,
        truncated_fields: ["content"],
      }) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(logDir2, "transcript_full.jsonl"),
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        content: fullBlock,
      }) + "\n",
      "utf8",
    );
    assert.equal(readTranscriptFinalResponse(cid2, { minStepIndex: 0, brainDirs: [dir] }), fullBlock);

    // When full transcript ALSO marks the step truncated, refuse to leak it
    const cid3 = "conv-trunc-3";
    const logDir3 = path.join(dir, cid3, ".system_generated", "logs");
    fs.mkdirSync(logDir3, { recursive: true });
    const badRow = JSON.stringify({
      step_index: 8,
      type: "PLANNER_RESPONSE",
      content: truncatedByField,
      truncated_fields: ["content"],
    }) + "\n";
    fs.writeFileSync(path.join(logDir3, "transcript.jsonl"), badRow, "utf8");
    fs.writeFileSync(path.join(logDir3, "transcript_full.jsonl"), badRow, "utf8");
    assert.equal(readTranscriptFinalResponse(cid3, { minStepIndex: 0, brainDirs: [dir] }), "");

    // Leading-line, trailing-line, and standalone <truncated N bytes> markers must be detected in all readers
    const cid4 = "conv-trunc-edges";
    const logDir4 = path.join(dir, cid4, ".system_generated", "logs");
    fs.mkdirSync(logDir4, { recursive: true });
    const leadingTrunc = "<truncated 128 bytes>\n尾部残段";
    const trailingTrunc = "首部残段\n<truncated 256 bytes>";
    const standaloneTrunc = "<truncated 64 bytes>";
    fs.writeFileSync(
      path.join(logDir4, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: leadingTrunc }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", content: trailingTrunc }),
        JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: standaloneTrunc }),
      ].join("\n") + "\n",
      "utf8",
    );
    const edgeReader = {
      conversationId: "",
      filePath: "",
      ino: 0,
      mtimeMs: 0,
      byteOffset: 0,
      remainder: "",
      decoder: null,
      entries: new Map(),
      responseEntries: new Map(),
    };
    readTranscriptThinkingByStep(cid4, { brainDirs: [dir], readerState: edgeReader });
    assert.equal(edgeReader.responseEntries.get(1)?.truncated, true);
    assert.equal(edgeReader.responseEntries.get(1)?.content, "");
    assert.equal(edgeReader.responseEntries.get(2)?.truncated, true);
    assert.equal(edgeReader.responseEntries.get(2)?.content, "");
    assert.equal(edgeReader.responseEntries.get(3)?.truncated, true);
    assert.equal(edgeReader.responseEntries.get(3)?.content, "");
    assert.equal(readTranscriptFinalResponse(cid4, { minStepIndex: 0, brainDirs: [dir] }), "");
    // Without transcript_full.jsonl, readConversationTranscriptWorkLog MUST NOT leak truncated responsePreview
    const wlNoFull = readConversationTranscriptWorkLog(cid4, { brainDirs: [dir] });
    assert.equal(wlNoFull.found, true);
    assert.equal(wlNoFull.turns[0].responsePreview, "");

    // With transcript_full.jsonl (and distinct cid to bypass mtime cache), responsePreview recovers complete text
    const cid5 = "conv-trunc-worklog-full";
    const logDir5 = path.join(dir, cid5, ".system_generated", "logs");
    fs.mkdirSync(logDir5, { recursive: true });
    const fullPreviewSource = `完整回复开头。${"细节内容".repeat(200)}完整回复结尾`;
    fs.writeFileSync(
      path.join(logDir5, "transcript.jsonl"),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: trailingTrunc }) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(logDir5, "transcript_full.jsonl"),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: fullPreviewSource }) + "\n",
      "utf8",
    );
    const wlWithFull = readConversationTranscriptWorkLog(cid5, { brainDirs: [dir] });
    assert.equal(wlWithFull.found, true);
    assert.equal(wlWithFull.turns[0].responsePreview, fullPreviewSource.slice(0, 600));
    assert.equal(wlWithFull.turns[0].responsePreview.includes("<truncated"), false);

    // Stripped content="" with truncated_fields:["content"] also recovers from transcript_full.jsonl
    const cid6 = "conv-trunc-worklog-stripped";
    const logDir6 = path.join(dir, cid6, ".system_generated", "logs");
    fs.mkdirSync(logDir6, { recursive: true });
    fs.writeFileSync(
      path.join(logDir6, "transcript.jsonl"),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "", truncated_fields: ["content"] }) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(logDir6, "transcript_full.jsonl"),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "完整恢复文本" }) + "\n",
      "utf8",
    );
    const wlStripped = readConversationTranscriptWorkLog(cid6, { brainDirs: [dir] });
    assert.equal(wlStripped.turns[0].responsePreview, "完整恢复文本");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
