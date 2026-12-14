import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRunner, ConversationStateStore } from "../src/agent-runner.mjs";
import { AgySessionPool } from "../src/agy-pool.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SILENT_LOGGER = { log() {}, warn() {}, error() {} };

test("AgentRunner executes independent topics from the same group sessionId in parallel and persists both turns without data loss", async () => {
  const dir = makeTempDir("workbench-runner-parallel-new-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const sessionId = "4_100001";
    const taskDelayMs = 160;

    let active = 0;
    let peakActive = 0;
    let seq = 0;
    const bothStarted = createDeferred();

    const mockPool = {
      runMainTurn: async ({ prompt, resumeConversationId }) => {
        assert.equal(resumeConversationId, null);
        active++;
        peakActive = Math.max(peakActive, active);
        if (active >= 2) bothStarted.resolve();
        const mySeq = ++seq;
        const convId = `conv-new-${mySeq}`;
        try {
          await sleep(taskDelayMs);
          return {
            result: {
              conversation_id: convId,
              status: "SUCCESS",
              response: `reply-${mySeq}:${prompt.includes("数据库慢查询") ? "db" : "deploy"}`,
              workLog: [],
            },
            warmHit: false,
          };
        } finally {
          active--;
        }
      },
      dropWarmSession() {},
      closeAll() {},
    };

    const runner = new AgentRunner({
      stateFile,
      useWarmPool: true,
      pool: mockPool,
      maxConcurrency: 3,
      conversationRouting: { mode: "auto", fastHeuristic: true, cleanupRouterConversations: false },
      logger: SILENT_LOGGER,
    });

    // Seed an older unrelated topic so L2 heuristic actively runs during routing
    runner.store.recordTurn({
      sessionId,
      conversationId: "conv-seed-0",
      topicSummary: "CDP 协议调试",
      senderName: "王五",
      userText: "WebSocket CDP 断连怎么排查",
      assistantText: "检查端口 9222",
      incomingMsgIds: ["m-seed"],
      outgoingMsgIds: ["out-seed"],
    });

    const t0 = Date.now();
    const p1 = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "张三",
      text: "帮我看下 MySQL 数据库慢查询优化方案",
      cleanText: "帮我看下 MySQL 数据库慢查询优化方案",
      allIds: ["m-alice-1"],
    });
    const p2 = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "李四",
      text: "请问下周灰度发布流程需要走哪些审批节点",
      cleanText: "请问下周灰度发布流程需要走哪些审批节点",
      allIds: ["m-bob-1"],
    });

    // Deterministically assert both turns are active simultaneously
    await Promise.race([
      bothStarted.promise,
      sleep(1000).then(() => {
        throw new Error("Expected both independent turns in the same group to overlap in flight");
      }),
    ]);

    const [r1, r2] = await Promise.all([p1, p2]);
    const elapsedMs = Date.now() - t0;

    assert.ok(peakActive >= 2, `expected peakActive >= 2, got ${peakActive}`);
    assert.ok(
      elapsedMs < taskDelayMs * 1.85,
      `expected parallel elapsed (${elapsedMs}ms) to be significantly less than serial sum (${taskDelayMs * 2}ms)`,
    );
    assert.equal(r1.decision.action, "new");
    assert.equal(r2.decision.action, "new");
    assert.notEqual(r1.conversationId, r2.conversationId);

    // Concurrent reply attachment + disk reload check (no overwrite or lost data)
    runner.attachReplyMsgIds(sessionId, r1.conversationId, ["out-alice-1"]);
    runner.attachReplyMsgIds(sessionId, r2.conversationId, ["out-bob-1"]);

    const reloaded = new ConversationStateStore(stateFile);
    const snap = reloaded.getSnapshot()[sessionId];
    assert.ok(snap, "session bucket must persist on disk");
    const convIds = new Set(snap.conversations.map((c) => c.conversationId));
    assert.ok(convIds.has("conv-seed-0"));
    assert.ok(convIds.has(r1.conversationId));
    assert.ok(convIds.has(r2.conversationId));

    const c1 = snap.conversations.find((c) => c.conversationId === r1.conversationId);
    const c2 = snap.conversations.find((c) => c.conversationId === r2.conversationId);
    assert.ok(c1.msgIds.includes("m-alice-1") && c1.msgIds.includes("out-alice-1"));
    assert.ok(c2.msgIds.includes("m-bob-1") && c2.msgIds.includes("out-bob-1"));
    assert.equal(snap.agentOutgoingCount, 3);

    // Internal chains and slots are cleanly drained
    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);
    assert.equal(runner._activeCount, 0);
    assert.equal(runner._waiters.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner executes different reused conversations in parallel within the same group while serializing the same conversationId", async () => {
  const dir = makeTempDir("workbench-runner-conv-lock-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const sessionId = "4_100001";

    const events = [];
    const activeByConv = new Map();
    const peakByConv = new Map();
    let totalActive = 0;
    let peakTotalActive = 0;

    const convADeferred1 = createDeferred();
    const convBStarted = createDeferred();
    let convACalls = 0;

    const mockPool = {
      runMainTurn: async ({ resumeConversationId, prompt }) => {
        const cid = resumeConversationId || "new";
        totalActive++;
        peakTotalActive = Math.max(peakTotalActive, totalActive);
        const cur = (activeByConv.get(cid) || 0) + 1;
        activeByConv.set(cid, cur);
        peakByConv.set(cid, Math.max(peakByConv.get(cid) || 0, cur));

        const tag = prompt.includes("A-1")
          ? "A-1"
          : prompt.includes("A-2")
            ? "A-2"
            : prompt.includes("B-1")
              ? "B-1"
              : "OTHER";
        events.push(`start:${cid}:${tag}`);

        try {
          if (tag === "A-1") {
            convACalls++;
            await convADeferred1.promise;
          } else if (tag === "B-1") {
            convBStarted.resolve();
            await sleep(40);
          } else {
            convACalls++;
            await sleep(30);
          }
          events.push(`end:${cid}:${tag}`);
          return {
            result: { conversation_id: cid, status: "SUCCESS", response: `ok:${tag}`, workLog: [] },
            warmHit: true,
          };
        } finally {
          activeByConv.set(cid, (activeByConv.get(cid) || 1) - 1);
          totalActive--;
        }
      },
      dropWarmSession() {},
      closeAll() {},
    };

    const runner = new AgentRunner({
      stateFile,
      useWarmPool: true,
      pool: mockPool,
      maxConcurrency: 3,
      conversationRouting: { mode: "auto", cleanupRouterConversations: false },
      logger: SILENT_LOGGER,
    });

    runner.store.recordTurn({
      sessionId,
      conversationId: "conv-A",
      topicSummary: "话题 A",
      senderName: "甲",
      userText: "A 问题",
      assistantText: "A 回复",
      incomingMsgIds: ["msg-A-0"],
      outgoingMsgIds: ["out-A-0"],
    });
    runner.store.recordTurn({
      sessionId,
      conversationId: "conv-B",
      topicSummary: "话题 B",
      senderName: "乙",
      userText: "B 问题",
      assistantText: "B 回复",
      incomingMsgIds: ["msg-B-0"],
      outgoingMsgIds: ["out-B-0"],
    });

    // Send A-1 (quotes conv-A), A-2 (quotes conv-A), and B-1 (quotes conv-B) simultaneously
    const pA1 = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "甲",
      text: "追问 A-1",
      cleanText: "追问 A-1",
      quotes: [{ ids: ["out-A-0"], text: "A 回复" }],
      allIds: ["msg-A-1"],
    });
    const pA2 = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "甲",
      text: "追问 A-2",
      cleanText: "追问 A-2",
      quotes: [{ ids: ["out-A-0"], text: "A 回复" }],
      allIds: ["msg-A-2"],
    });
    const pB1 = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "乙",
      text: "追问 B-1",
      cleanText: "追问 B-1",
      quotes: [{ ids: ["out-B-0"], text: "B 回复" }],
      allIds: ["msg-B-1"],
    });

    // B-1 MUST start and even finish while A-1 is still blocked!
    await Promise.race([
      convBStarted.promise,
      sleep(1000).then(() => {
        throw new Error("Expected conv-B turn to run in parallel while conv-A is blocked");
      }),
    ]);
    const rB1 = await pB1;
    assert.equal(rB1.conversationId, "conv-B");
    assert.equal(rB1.replyText, "ok:B-1");

    // While A-1 is still held, A-2 MUST NOT have started yet
    assert.equal(convACalls, 1);
    assert.equal(events.includes("start:conv-A:A-2"), false);

    // Now release A-1 -> A-2 runs strictly after A-1 ends
    convADeferred1.resolve();
    const [rA1, rA2] = await Promise.all([pA1, pA2]);

    assert.equal(rA1.replyText, "ok:A-1");
    assert.equal(rA2.replyText, "ok:A-2");
    assert.equal(peakByConv.get("conv-A"), 1, "same conversationId must never execute concurrently");
    assert.ok(peakTotalActive >= 2, `different conversations in same group should overlap (got ${peakTotalActive})`);
    assert.ok(
      events.indexOf("end:conv-A:A-1") < events.indexOf("start:conv-A:A-2"),
      `A-2 must start after A-1 finishes, got events=${JSON.stringify(events)}`,
    );

    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);
    assert.equal(runner._activeCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner serializes same conversationId selected by LLM router without starving global slots for new conversations", async () => {
  const dir = makeTempDir("workbench-runner-router-reuse-slot-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const sessionId = "4_slot_fairness";

    const a1Gate = createDeferred();
    const newStarted = createDeferred();
    const events = [];
    let activeSameConv = 0;
    let peakSameConv = 0;

    const mockPool = {
      runRouterTurn: async (prompt) => {
        const isNew = prompt.includes("独立新话题");
        return {
          result: {
            conversation_id: "conv-router",
            status: "SUCCESS",
            response: JSON.stringify(
              isNew
                ? { action: "new", conversationId: "", topicSummary: "新话题", reason: "unrelated" }
                : { action: "reuse", conversationId: "conv-shared-1", topicSummary: "旧话题", reason: "same_topic" },
            ),
          },
          warmHit: true,
        };
      },
      runMainTurn: async ({ resumeConversationId, prompt }) => {
        const tag = prompt.includes("R1") ? "R1" : prompt.includes("R2") ? "R2" : "NEW";
        events.push(`start:${tag}`);
        if (resumeConversationId === "conv-shared-1") {
          activeSameConv++;
          peakSameConv = Math.max(peakSameConv, activeSameConv);
        }
        try {
          if (tag === "R1") {
            await a1Gate.promise;
          } else if (tag === "NEW") {
            newStarted.resolve();
            await sleep(30);
          } else {
            await sleep(20);
          }
          events.push(`end:${tag}`);
          return {
            result: {
              conversation_id: resumeConversationId || "conv-new-parallel",
              status: "SUCCESS",
              response: `done:${tag}`,
              workLog: [],
            },
            warmHit: Boolean(resumeConversationId),
          };
        } finally {
          if (resumeConversationId === "conv-shared-1") {
            activeSameConv--;
          }
        }
      },
      dropWarmSession() {},
      closeAll() {},
    };

    // maxConcurrency = 2: R1 holds slot #1 on conv-shared-1; R2 queues on conv-shared-1 (must NOT hold slot #2);
    // NEW must grab slot #2 immediately while R1 is still running!
    const runner = new AgentRunner({
      stateFile,
      useWarmPool: true,
      pool: mockPool,
      maxConcurrency: 2,
      conversationRouting: { mode: "auto", fastHeuristic: false, cleanupRouterConversations: false },
      logger: SILENT_LOGGER,
    });

    runner.store.recordTurn({
      sessionId,
      conversationId: "conv-shared-1",
      topicSummary: "旧话题",
      senderName: "甲",
      userText: "初始问题",
      assistantText: "初始回答",
      incomingMsgIds: ["m0"],
    });

    const pR1 = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "甲",
      text: "继续 R1",
      cleanText: "继续 R1",
      allIds: ["m-r1"],
    });
    const pR2 = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "甲",
      text: "继续 R2",
      cleanText: "继续 R2",
      allIds: ["m-r2"],
    });
    const pNew = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "乙",
      text: "独立新话题",
      cleanText: "独立新话题",
      allIds: ["m-new"],
    });

    // NEW must NOT be starved by queued R2!
    await Promise.race([
      newStarted.promise,
      sleep(1000).then(() => {
        throw new Error("Queued reuse turn R2 starved global concurrency slot from independent NEW turn");
      }),
    ]);
    const rNew = await pNew;
    assert.equal(rNew.replyText, "done:NEW");
    assert.equal(events.includes("start:R2"), false, "R2 must still wait for R1 on conv-shared-1");

    a1Gate.resolve();
    const [r1, r2] = await Promise.all([pR1, pR2]);
    assert.equal(r1.replyText, "done:R1");
    assert.equal(r2.replyText, "done:R2");
    assert.equal(peakSameConv, 1);
    assert.ok(events.indexOf("end:R1") < events.indexOf("start:R2"));
    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);
    assert.equal(runner._activeCount, 0);
    assert.equal(runner._waiters.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner strictly enforces global maxConcurrency including microtask slot handoff", async () => {
  const dir = makeTempDir("workbench-runner-max-concurrency-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const sessionId = "4_cap_group";

    let active = 0;
    let peakActive = 0;
    let seq = 0;

    const mockPool = {
      runMainTurn: async () => {
        active++;
        peakActive = Math.max(peakActive, active);
        const mySeq = ++seq;
        try {
          await sleep(60);
          return {
            result: { conversation_id: `conv-cap-${mySeq}`, status: "SUCCESS", response: `ok-${mySeq}`, workLog: [] },
            warmHit: false,
          };
        } finally {
          active--;
        }
      },
      dropWarmSession() {},
      closeAll() {},
    };

    const runner = new AgentRunner({
      stateFile,
      useWarmPool: true,
      pool: mockPool,
      maxConcurrency: 2,
      conversationRouting: { mode: "always-new", cleanupRouterConversations: false },
      logger: SILENT_LOGGER,
    });

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        runner.handleMessage({
          sessionId: i < 4 ? sessionId : `4_other_${i}`,
          chatType: "group",
          senderName: `用户${i}`,
          text: `独立任务 ${i}`,
          cleanText: `独立任务 ${i}`,
          allIds: [`m-cap-${i}`],
        }),
      ),
    );

    assert.equal(results.length, 6);
    assert.equal(peakActive, 2, `peakActive should hit maxConcurrency=2 and never exceed it, got ${peakActive}`);
    assert.equal(runner._activeCount, 0);
    assert.equal(runner._waiters.length, 0);
    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);

    // Direct microtask slot-handoff stress test with maxConcurrency=1:
    // Ensure a newcomer calling _acquireSlot() right after _releaseSlot() cannot steal a waiter's slot.
    const singleRunner = new AgentRunner({
      stateFile: path.join(dir, "single.json"),
      useWarmPool: false,
      maxConcurrency: 1,
      logger: SILENT_LOGGER,
    });
    let slotActive = 0;
    let slotPeak = 0;
    const gate1 = createDeferred();

    const s1 = singleRunner._runWithSlot(async () => {
      slotActive++;
      slotPeak = Math.max(slotPeak, slotActive);
      await gate1.promise;
      slotActive--;
      return "s1";
    });
    const s2 = singleRunner._runWithSlot(async () => {
      slotActive++;
      slotPeak = Math.max(slotPeak, slotActive);
      await sleep(25);
      slotActive--;
      return "s2";
    });

    // Release s1 and immediately race a synchronous newcomer s3 on the same turn
    gate1.resolve();
    const s3 = singleRunner._runWithSlot(async () => {
      slotActive++;
      slotPeak = Math.max(slotPeak, slotActive);
      await sleep(25);
      slotActive--;
      return "s3";
    });

    const order = await Promise.all([s1, s2, s3]);
    assert.deepEqual(order, ["s1", "s2", "s3"]);
    assert.equal(slotPeak, 1, `maxConcurrency=1 must never be exceeded during slot handoff, got ${slotPeak}`);
    assert.equal(singleRunner._activeCount, 0);
    assert.equal(singleRunner._waiters.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner releases slots and cleans up route/conversation chains on errors without wedging subsequent turns", async () => {
  const dir = makeTempDir("workbench-runner-error-cleanup-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const sessionId = "4_err_group";

    let attempt = 0;
    const mockPool = {
      runMainTurn: async ({ prompt, resumeConversationId }) => {
        attempt++;
        if (prompt.includes("FAIL_NEW")) {
          throw new Error("boom-new");
        }
        if (prompt.includes("TIMEOUT_REUSE")) {
          const err = new Error("boom-timeout");
          err.timedOut = true;
          throw err;
        }
        return {
          result: {
            conversation_id: resumeConversationId || `conv-ok-${attempt}`,
            status: "SUCCESS",
            response: `recovered:${prompt.includes("AFTER_REUSE") ? "reuse" : "new"}`,
            workLog: [],
          },
          warmHit: Boolean(resumeConversationId),
        };
      },
      dropWarmSession() {},
      closeAll() {},
    };

    const runner = new AgentRunner({
      stateFile,
      useWarmPool: true,
      pool: mockPool,
      maxConcurrency: 1,
      conversationRouting: { mode: "auto", cleanupRouterConversations: false },
      logger: SILENT_LOGGER,
    });

    runner.store.recordTurn({
      sessionId,
      conversationId: "conv-err-1",
      topicSummary: "错误恢复话题",
      senderName: "甲",
      userText: "初始问题",
      assistantText: "初始回答",
      incomingMsgIds: ["m-init"],
      outgoingMsgIds: ["out-init"],
    });

    // 1. Error in new conversation -> releases slot & cleans _routeChains
    await assert.rejects(
      () =>
        runner.handleMessage({
          sessionId,
          chatType: "group",
          senderName: "乙",
          text: "FAIL_NEW 独立问题",
          cleanText: "FAIL_NEW 独立问题",
          allIds: ["m-fail-new"],
        }),
      /boom-new/,
    );
    assert.equal(runner._activeCount, 0);
    assert.equal(runner._waiters.length, 0);
    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);

    // 2. Timeout error in reused conversation while another turn is queued on the same conversationId ->
    //    first fails, second still executes cleanly, and chains/slots drain to 0
    const pFailReuse = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "甲",
      text: "TIMEOUT_REUSE",
      cleanText: "TIMEOUT_REUSE",
      quotes: [{ ids: ["out-init"], text: "初始回答" }],
      allIds: ["m-fail-reuse"],
    });
    const pAfterReuse = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "甲",
      text: "AFTER_REUSE",
      cleanText: "AFTER_REUSE",
      quotes: [{ ids: ["out-init"], text: "初始回答" }],
      allIds: ["m-after-reuse"],
    });

    await assert.rejects(() => pFailReuse, /boom-timeout/);
    const afterRes = await pAfterReuse;
    assert.equal(afterRes.replyText, "recovered:reuse");
    assert.equal(afterRes.conversationId, "conv-err-1");
    assert.equal(runner._activeCount, 0);
    assert.equal(runner._waiters.length, 0);
    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);

    // 3. Unexpected exception inside decideConversation -> cleans _routeChains without leaking slots or blocking next call
    const origDecide = runner.decideConversation.bind(runner);
    let throwOnce = true;
    runner.decideConversation = async (msg, now) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("router-unexpected-crash");
      }
      return origDecide(msg, now);
    };

    await assert.rejects(
      () =>
        runner.handleMessage({
          sessionId,
          chatType: "group",
          senderName: "丙",
          text: "触发路由异常",
          cleanText: "触发路由异常",
          allIds: ["m-route-err"],
        }),
      /router-unexpected-crash/,
    );
    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._activeCount, 0);

    const okAfterRouteErr = await runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "丙",
      text: "路由异常后的独立新问题",
      cleanText: "路由异常后的独立新问题",
      allIds: ["m-after-route-err"],
    });
    assert.equal(okAfterRouteErr.replyText, "recovered:new");
    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);
    assert.equal(runner._activeCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner preserves backward-compatible enqueue(sessionId, taskFn) and non-disruptive /reset behavior", async () => {
  const dir = makeTempDir("workbench-runner-compat-");
  try {
    const stateFile = path.join(dir, "sessions.json");
    const events = [];
    const dropped = [];
    const inFlightGate = createDeferred();
    const inFlightStarted = createDeferred();

    const mockPool = {
      runMainTurn: async ({ resumeConversationId }) => {
        inFlightStarted.resolve();
        await inFlightGate.promise;
        return {
          result: { conversation_id: resumeConversationId || "conv-new", status: "SUCCESS", response: "done", workLog: [] },
          warmHit: true,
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
      maxConcurrency: 2,
      conversationRouting: { mode: "auto", cleanupRouterConversations: false },
      logger: SILENT_LOGGER,
    });

    // 1. Legacy enqueue(sessionId, taskFn) serializes per sessionId & cleans _sessionChains even on error
    const e1 = runner.enqueue("sess-legacy", async () => {
      events.push("e1-start");
      await sleep(40);
      events.push("e1-end");
      throw new Error("e1-fail");
    });
    const e2 = runner.enqueue("sess-legacy", async () => {
      events.push("e2-start");
      events.push("e2-end");
      return "e2-ok";
    });
    await assert.rejects(() => e1, /e1-fail/);
    assert.equal(await e2, "e2-ok");
    assert.deepEqual(events, ["e1-start", "e1-end", "e2-start", "e2-end"]);
    assert.equal(runner._sessionChains.size, 0);
    assert.equal(runner._activeCount, 0);

    // 2. /reset while conv-active is running: drops idle conv-idle, clears store immediately, does NOT drop in-flight conv-active
    const sessionId = "4_reset_grp";
    runner.store.recordTurn({
      sessionId,
      conversationId: "conv-active",
      topicSummary: "运行中话题",
      senderName: "甲",
      userText: "运行中",
      assistantText: "回复中",
      incomingMsgIds: ["m-act"],
      outgoingMsgIds: ["out-act"],
    });
    runner.store.recordTurn({
      sessionId,
      conversationId: "conv-idle",
      topicSummary: "空闲话题",
      senderName: "乙",
      userText: "空闲",
      assistantText: "空闲回复",
      incomingMsgIds: ["m-idle"],
      outgoingMsgIds: ["out-idle"],
    });

    const pActive = runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "甲",
      text: "继续运行中话题",
      cleanText: "继续运行中话题",
      quotes: [{ ids: ["out-act"], text: "回复中" }],
      allIds: ["m-act-2"],
    });
    await inFlightStarted.promise;

    const resetRes = await runner.handleMessage({
      sessionId,
      chatType: "group",
      senderName: "乙",
      text: "/reset",
      cleanText: "/reset",
      allIds: ["m-reset"],
    });
    assert.equal(resetRes.decision.resetOnly, true);
    assert.deepEqual(dropped, ["conv-idle"]);
    assert.equal(runner.store.getActiveCandidates(sessionId, { idleTimeoutMs: 0, maxTurnsPerConversation: 0 }).length, 0);

    inFlightGate.resolve();
    const activeRes = await pActive;
    assert.equal(activeRes.replyText, "done");
    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);
    assert.equal(runner._activeCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentRunner with real AgySessionPool runs concurrent new and distinct-reuse conversations in the same group in parallel", async () => {
  const dir = makeTempDir("workbench-runner-real-pool-parallel-");
  const mockAgyScript = path.join(dir, "mock-agy-parallel.mjs");
  const eventLogFile = path.join(dir, "events.jsonl");
  const turnDelayMs = 260;
  fs.writeFileSync(
    mockAgyScript,
    `import fs from "node:fs";
import readline from "node:readline";
const eventLog = ${JSON.stringify(eventLogFile)};
const delayMs = ${turnDelayMs};
const resumeIdx = process.argv.indexOf("--resume");
const convId =
  resumeIdx >= 0 && process.argv[resumeIdx + 1]
    ? process.argv[resumeIdx + 1]
    : "conv-proc-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg = {};
  try { msg = JSON.parse(line); } catch {}
  const content = String(msg.message?.content || msg.content || "");
  const label = content.includes("TOPIC_ONE")
    ? "ONE"
    : content.includes("TOPIC_TWO")
      ? "TWO"
      : content.includes("FOLLOW_ONE")
        ? "FOLLOW_ONE"
        : "FOLLOW_TWO";
  fs.appendFileSync(eventLog, JSON.stringify({ phase: "start", label, pid: process.pid, ts: Date.now() }) + "\\n");
  setTimeout(() => {
    fs.appendFileSync(eventLog, JSON.stringify({ phase: "end", label, pid: process.pid, ts: Date.now() }) + "\\n");
    process.stdout.write(JSON.stringify({
      event: "result",
      result: {
        conversation_id: convId,
        status: "SUCCESS",
        response: "pid=" + process.pid + " " + label,
      },
    }) + "\\n");
  }, delayMs);
});
`,
    "utf8",
  );

  const stateFile = path.join(dir, "sessions.json");
  const pool = new AgySessionPool({
    agyBin: process.execPath,
    cwd: dir,
    mainBaseArgs: [mockAgyScript],
    maxWarmSessions: 4,
    enableStandby: true,
    logger: SILENT_LOGGER,
  });
  const runner = new AgentRunner({
    stateFile,
    useWarmPool: true,
    pool,
    maxConcurrency: 3,
    conversationRouting: { mode: "auto", fastHeuristic: true, cleanupRouterConversations: false },
    logger: SILENT_LOGGER,
  });

  runner.prewarm();
  await pool.standby.readyPromise;

  const readEvents = () =>
    fs
      .readFileSync(eventLogFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));

  try {
    const sessionId = "4_real_pool_grp";

    // 1. Two concurrent new conversations (standby + newly spawned process)
    const t0 = Date.now();
    const [r1, r2] = await Promise.all([
      runner.handleMessage({
        sessionId,
        chatType: "group",
        senderName: "甲",
        text: "TOPIC_ONE 排查构建缓存",
        cleanText: "TOPIC_ONE 排查构建缓存",
        allIds: ["m-p1"],
      }),
      runner.handleMessage({
        sessionId,
        chatType: "group",
        senderName: "乙",
        text: "TOPIC_TWO 咨询接口鉴权",
        cleanText: "TOPIC_TWO 咨询接口鉴权",
        allIds: ["m-p2"],
      }),
    ]);
    const elapsedNewMs = Date.now() - t0;

    assert.notEqual(r1.conversationId, r2.conversationId);
    assert.match(r1.replyText, /ONE/);
    assert.match(r2.replyText, /TWO/);
    assert.notEqual(
      r1.replyText.split(" ")[0],
      r2.replyText.split(" ")[0],
      "concurrent new turns must run on distinct agy processes",
    );
    const newEvents = readEvents();
    const oneStart = newEvents.find((e) => e.phase === "start" && e.label === "ONE");
    const twoStart = newEvents.find((e) => e.phase === "start" && e.label === "TWO");
    const oneEnd = newEvents.find((e) => e.phase === "end" && e.label === "ONE");
    const twoEnd = newEvents.find((e) => e.phase === "end" && e.label === "TWO");
    assert.ok(
      Math.max(oneStart.ts, twoStart.ts) < Math.min(oneEnd.ts, twoEnd.ts),
      `expected real-pool new turns to overlap in time: ${JSON.stringify(newEvents)}`,
    );
    assert.ok(
      elapsedNewMs < turnDelayMs * 1.9,
      `expected concurrent real-pool new turns (${elapsedNewMs}ms) to finish faster than serial (${turnDelayMs * 2}ms)`,
    );

    runner.attachReplyMsgIds(sessionId, r1.conversationId, ["out-p1"]);
    runner.attachReplyMsgIds(sessionId, r2.conversationId, ["out-p2"]);

    // 2. Two concurrent warm-hit reuse turns on different conversationIds in the same group
    const t1 = Date.now();
    const [f1, f2] = await Promise.all([
      runner.handleMessage({
        sessionId,
        chatType: "group",
        senderName: "甲",
        text: "FOLLOW_ONE 继续补充下细节",
        cleanText: "FOLLOW_ONE 继续补充下细节",
        quotes: [{ ids: ["out-p1"], text: r1.replyText }],
        allIds: ["m-f1"],
      }),
      runner.handleMessage({
        sessionId,
        chatType: "group",
        senderName: "乙",
        text: "FOLLOW_TWO 顺便看下超时配置",
        cleanText: "FOLLOW_TWO 顺便看下超时配置",
        quotes: [{ ids: ["out-p2"], text: r2.replyText }],
        allIds: ["m-f2"],
      }),
    ]);
    const elapsedReuseMs = Date.now() - t1;

    assert.equal(f1.conversationId, r1.conversationId);
    assert.equal(f2.conversationId, r2.conversationId);
    assert.equal(f1.timing.warmHit, true);
    assert.equal(f2.timing.warmHit, true);
    assert.match(f1.replyText, /FOLLOW_ONE/);
    assert.match(f2.replyText, /FOLLOW_TWO/);
    const allEvents = readEvents();
    const f1Start = allEvents.find((e) => e.phase === "start" && e.label === "FOLLOW_ONE");
    const f2Start = allEvents.find((e) => e.phase === "start" && e.label === "FOLLOW_TWO");
    const f1End = allEvents.find((e) => e.phase === "end" && e.label === "FOLLOW_ONE");
    const f2End = allEvents.find((e) => e.phase === "end" && e.label === "FOLLOW_TWO");
    assert.ok(
      Math.max(f1Start.ts, f2Start.ts) < Math.min(f1End.ts, f2End.ts),
      `expected real-pool reuse turns to overlap in time: ${JSON.stringify(allEvents)}`,
    );
    assert.ok(
      elapsedReuseMs < turnDelayMs * 1.9,
      `expected concurrent real-pool reuse turns (${elapsedReuseMs}ms) to finish faster than serial (${turnDelayMs * 2}ms)`,
    );

    assert.equal(runner._routeChains.size, 0);
    assert.equal(runner._conversationChains.size, 0);
    assert.equal(runner._activeCount, 0);
  } finally {
    runner.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
