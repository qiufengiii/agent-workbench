import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgyStreamSession } from "../src/agy-pool.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "wb-collab-recovery-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function createControllableSessionFactory(handler) {
  let seq = 0;
  return (opts) => {
    const defaultId = `fake-conv-${++seq}`;
    let closed = false;
    let pendingReject = null;
    const session = {
      alive: true,
      turnCount: 0,
      conversationId: opts.resumeConversationId || "",
      args: opts.args,
      resumeConversationId: opts.resumeConversationId || "",
      emitConversationId(id) {
        session.conversationId = String(id || "");
        opts.onConversationId?.(session.conversationId);
      },
      async sendTurn(prompt, timeoutMs, turnOpts = {}) {
        const res = await new Promise((resolve, reject) => {
          pendingReject = reject;
          const emitConv = (id) => {
            session.conversationId = String(id || "");
            opts.onConversationId?.(session.conversationId);
            turnOpts.onConversationId?.(session.conversationId);
          };
          Promise.resolve(
            handler({
              ...opts,
              session,
              prompt,
              defaultConversationId: opts.resumeConversationId || defaultId,
              emitConversationId: emitConv,
              onProgress: turnOpts.onProgress || (() => {}),
              isClosed: () => closed,
            }),
          ).then(
            (val) => {
              pendingReject = null;
              resolve(val);
            },
            (err) => {
              pendingReject = null;
              reject(err);
            },
          );
        });
        session.turnCount += 1;
        const convId =
          (typeof res === "object" && res?.conversation_id) ||
          session.conversationId ||
          opts.resumeConversationId ||
          defaultId;
        session.conversationId = convId;
        return typeof res === "string"
          ? { conversation_id: convId, response: res, workLog: [] }
          : { conversation_id: convId, workLog: [], ...res };
      },
      async abortTurn(reason = "aborted") {
        closed = true;
        session.alive = false;
        if (pendingReject) {
          const rej = pendingReject;
          pendingReject = null;
          const err = new Error(reason);
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      close() {
        closed = true;
        session.alive = false;
        if (pendingReject) {
          const rej = pendingReject;
          pendingReject = null;
          rej(new Error("agy stream-json session closed"));
        }
      },
      async closeAndWait() {
        session.close();
      },
    };
    return session;
  };
}

test("AgyStreamSession emits onConversationId immediately on init and step_update before turn completes", async (t) => {
  const dir = makeTempDir("wb-agy-conv-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case 1: conversation_id emitted on init
  const fakeScriptInit = path.join(dir, "fake-agy-init.mjs");
  fs.writeFileSync(
    fakeScriptInit,
    `
import readline from "node:readline";
console.log(JSON.stringify({ event: "init", conversation_id: "conv-from-init-123" }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  console.log(JSON.stringify({
    event: "step_update",
    step_update: { step_index: 1, step_type: "tool", state: "RUNNING", tool_name: "read_file", tool_info: { name: "read_file", parameters: { path: "a.js" } } }
  }));
});
`,
    "utf8",
  );

  const initCaptured = [];
  const progressConvIds = [];
  const s1 = new AgyStreamSession({
    agyBin: process.execPath,
    args: [fakeScriptInit],
    cwd: dir,
    initTimeoutMs: 5000,
    onConversationId: (id) => initCaptured.push(id),
  });
  try {
    await s1.readyPromise;
    assert.deepEqual(initCaptured, ["conv-from-init-123"]);
    const turnCaptured = [];
    const turnPromise = s1.sendTurn("hello", 10000, {
      onConversationId: (id) => turnCaptured.push(id),
      onProgress: (p) => {
        if (p.conversationId) progressConvIds.push(p.conversationId);
      },
    });
    await waitFor(() => progressConvIds.length > 0);
    assert.deepEqual(turnCaptured, ["conv-from-init-123"]);
    assert.equal(progressConvIds[0], "conv-from-init-123");
    await s1.closeAndWait({ immediate: true });
    await assert.rejects(() => turnPromise);
  } finally {
    await s1.closeAndWait({ immediate: true });
  }

  // Case 2: init has empty conversation_id, step_update delivers conversation_id mid-turn
  const fakeScriptStep = path.join(dir, "fake-agy-step.mjs");
  fs.writeFileSync(
    fakeScriptStep,
    `
import readline from "node:readline";
console.log(JSON.stringify({ event: "init", conversation_id: "" }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  console.log(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "conv-from-step-456",
      step_index: 1,
      step_type: "tool",
      state: "DONE",
      tool_name: "read_file",
      tool_info: { name: "read_file", parameters: { path: "b.js" } }
    }
  }));
});
`,
    "utf8",
  );

  const stepCaptured = [];
  const stepTurnCaptured = [];
  const stepProgressConvIds = [];
  const s2 = new AgyStreamSession({
    agyBin: process.execPath,
    args: [fakeScriptStep],
    cwd: dir,
    initTimeoutMs: 5000,
    onConversationId: (id) => stepCaptured.push(id),
  });
  try {
    await s2.readyPromise;
    assert.deepEqual(stepCaptured, []);
    const turnPromise = s2.sendTurn("world", 10000, {
      onConversationId: (id) => stepTurnCaptured.push(id),
      onProgress: (p) => {
        if (p.conversationId) stepProgressConvIds.push(p.conversationId);
      },
    });
    await waitFor(() => stepCaptured.includes("conv-from-step-456"));
    assert.deepEqual(stepCaptured, ["conv-from-step-456"]);
    assert.deepEqual(stepTurnCaptured, ["conv-from-step-456"]);
    assert.equal(stepProgressConvIds[0], "conv-from-step-456");
    await s2.closeAndWait({ immediate: true });
    await assert.rejects(() => turnPromise);
  } finally {
    await s2.closeAndWait({ immediate: true });
  }
});

test("Graceful stop preserves conversationId, progress, FIFO queues without error cards, and restart auto-resumes with --resume", async (t) => {
  const dir = makeTempDir("wb-recovery-graceful-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let releaseFirstTurn = null;
  const firstSessionFactory = createControllableSessionFactory(async ({ emitConversationId, onProgress }) => {
    emitConversationId("conv-live-001");
    onProgress({
      summary: "正在修改 src/demo.mjs",
      conversationId: "conv-live-001",
      planSteps: [
        { title: "阅读源码", status: "done" },
        { title: "编写修复", status: "active" },
        { title: "运行单测", status: "pending" },
      ],
      workLog: [
        { id: "w1", kind: "tool", toolName: "read_file", detail: "src/demo.mjs", state: "done", stepIndex: 1 },
        { id: "w2", kind: "tool", toolName: "edit_file", detail: "src/demo.mjs", state: "running", stepIndex: 2 },
      ],
    });
    await new Promise((resolve) => {
      releaseFirstTurn = resolve;
    });
    return "不应在停机前返回";
  });

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: firstSessionFactory,
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 20 },
    logger: makeSilentLogger(),
  });

  const created = mgr1.createChat({ title: "优雅重启续跑测试", defaultCwd: dir });
  const chatId = created.id;
  const modId = created.members[0].id;

  const p1 = mgr1._enqueueMemberTurn(chatId, modId, {
    triggerPrompt: "第一项长任务：重构缓存层",
    fromLabel: "我",
  });
  await waitFor(() => mgr1.getRawChat(chatId).members[0].conversationId === "conv-live-001");

  // Enqueue two follow-up messages while turn 1 is in flight (FIFO order must survive restart)
  const p2 = mgr1._enqueueMemberTurn(chatId, modId, {
    triggerPrompt: "排队任务 A：补充缓存监控",
    fromLabel: "我",
  });
  const p3 = mgr1._enqueueMemberTurn(chatId, modId, {
    triggerPrompt: "排队任务 B：更新文档",
    fromLabel: "我",
  });
  await waitFor(() => (mgr1.getRawChat(chatId).checkpoint?.queues?.[modId] || []).length === 2);

  // Graceful stop while turn 1 is running
  await mgr1.stop();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.interruptedForRestart, true);
  assert.equal(r2.interruptedForRestart, true);
  assert.equal(r3.interruptedForRestart, true);
  assert.equal(releaseFirstTurn !== null, true);

  // Inspect persisted state on disk before restart
  const persistedFile = mgr1.getChatFilePath(chatId);
  const onDisk = JSON.parse(fs.readFileSync(persistedFile, "utf8"));
  assert.equal(onDisk.checkpoint?.status, "pending");
  assert.equal(onDisk.checkpoint?.inFlight?.[modId]?.conversationId, "conv-live-001");
  assert.equal(onDisk.checkpoint?.inFlight?.[modId]?.planSteps?.length, 3);
  assert.match(onDisk.checkpoint?.inFlight?.[modId]?.workLogSummary || "", /read_file/);
  assert.equal(onDisk.checkpoint?.queues?.[modId]?.length, 2);
  assert.equal(onDisk.members[0].status, "interrupted");
  assert.equal(onDisk.members[0].conversationId, "conv-live-001");
  assert.equal(
    onDisk.timeline.some((e) => e.subtitle === "执行失败" || e.level === "error"),
    false,
    "graceful shutdown must never write an error card",
  );
  assert.equal(
    onDisk.timeline.some((e) => e.meta?.eventType === "collab_checkpoint_saved"),
    true,
    "graceful shutdown must record checkpoint saved notice",
  );

  // Restart manager from same temp directory
  const resumedCalls = [];
  const secondSessionFactory = createControllableSessionFactory(async ({ args, resumeConversationId, prompt }) => {
    resumedCalls.push({ args, resumeConversationId, prompt });
    if (resumedCalls.length === 1) return "断点续传已完成缓存层重构";
    if (resumedCalls.length === 2) return "已完成排队任务 A";
    return "已完成排队任务 B";
  });

  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: secondSessionFactory,
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 25, autoResumeOnStartup: true },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());

  // Before startAutoRecovery: pending recovery DTO & summary counts must match contract
  const loadedApi = mgr2.getChat(chatId);
  assert.equal(loadedApi.members[0].status, "interrupted");
  assert.equal(loadedApi.recovery?.status, "pending");
  assert.equal(loadedApi.recovery?.hasCheckpoint, true);
  assert.equal(loadedApi.recovery?.totalQueued, 2);
  assert.equal(loadedApi.recovery?.members?.length, 1);
  assert.equal(loadedApi.recovery?.members[0].memberId, modId);
  assert.equal(loadedApi.recovery?.members[0].hasConversationId, true);
  assert.equal(loadedApi.recovery?.members[0].queuedCount, 2);
  assert.equal(mgr2.getSummary().pendingRecoveryCount, 1);
  assert.equal(mgr2.getSummary().resumingCount, 0);

  // Trigger startup auto-recovery
  const sched = mgr2.startAutoRecovery();
  assert.deepEqual(sched.scheduledChatIds, [chatId]);

  await waitFor(() => resumedCalls.length === 3 && mgr2.getChat(chatId).recovery === null);

  // Verify --resume reused original conversationId and recovery prompt includes idempotency guardrail
  assert.equal(resumedCalls[0].resumeConversationId, "conv-live-001");
  assert.equal(resumedCalls[0].args.includes("--resume"), true);
  assert.equal(resumedCalls[0].args.includes("conv-live-001"), true);
  assert.match(resumedCalls[0].prompt, /断点续传/);
  assert.match(resumedCalls[0].prompt, /第一项长任务：重构缓存层/);
  assert.match(resumedCalls[0].prompt, /编写修复/);
  assert.match(resumedCalls[0].prompt, /幂等|副作用|无限重启/);

  // Verify queued turns executed in original FIFO order after resumed turn
  assert.match(resumedCalls[1].prompt, /排队任务 A/);
  assert.match(resumedCalls[2].prompt, /排队任务 B/);

  const finalChat = mgr2.getChat(chatId);
  assert.equal(finalChat.recovery, null);
  assert.equal(mgr2.getRawChat(chatId).checkpoint, null);
  assert.equal(finalChat.members[0].status, "idle");
  assert.equal(mgr2.getSummary().pendingRecoveryCount, 0);
  assert.equal(mgr2.getSummary().resumingCount, 0);
});

test("Crash recovery (without stop()) restores live persisted checkpoint and ignores archived chats", async (t) => {
  const dir = makeTempDir("wb-recovery-crash-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const crashSessionFactory = createControllableSessionFactory(async ({ emitConversationId, onProgress }) => {
    emitConversationId("conv-crash-777");
    onProgress({
      summary: "已完成工具扫描",
      conversationId: "conv-crash-777",
      planSteps: [{ title: "扫描日志", status: "active" }],
      workLog: [{ id: "t1", kind: "tool", toolName: "read_file", detail: "app.log", state: "done", stepIndex: 1 }],
    });
    // Hang forever to simulate SIGKILL mid-flight
    await new Promise(() => {});
  });

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: crashSessionFactory,
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });

  const activeChat = mgr1.createChat({ title: "崩溃恢复对话", defaultCwd: dir });
  const archivedChat = mgr1.createChat({ title: "已归档对话", defaultCwd: dir });
  mgr1.updateChat(archivedChat.id, { status: "archived" });

  void mgr1.sendOwnerMessage(activeChat.id, "排查线上 OOM 问题").catch(() => {});

  // Wait until throttled checkpoint write persists tool completion & conversationId to disk
  const chatFile = mgr1.getChatFilePath(activeChat.id);
  await waitFor(() => {
    const raw = JSON.parse(fs.readFileSync(chatFile, "utf8"));
    const modId = activeChat.members[0].id;
    return raw.checkpoint?.status === "live" && raw.checkpoint?.inFlight?.[modId]?.conversationId === "conv-crash-777";
  });

  // Also inject a stale checkpoint into archived chat on disk to ensure archived chats are never recovered
  const archivedFile = mgr1.getChatFilePath(archivedChat.id);
  const archivedRaw = JSON.parse(fs.readFileSync(archivedFile, "utf8"));
  archivedRaw.checkpoint = {
    version: 1,
    status: "pending",
    reason: "stale",
    interruptedAt: Date.now(),
    inFlight: {
      [archivedChat.members[0].id]: {
        memberId: archivedChat.members[0].id,
        triggerPrompt: "不应恢复",
        conversationId: "conv-arch",
      },
    },
    queues: {},
  };
  fs.writeFileSync(archivedFile, JSON.stringify(archivedRaw, null, 2));

  // Do NOT call mgr1.stop() — simulate hard crash and fresh process boot
  const recoveredCalls = [];
  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ chatId, resumeConversationId, prompt }) => {
      recoveredCalls.push({ chatId, resumeConversationId, prompt });
      return "崩溃恢复完成：已定位内存泄漏点";
    }),
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 10 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());

  assert.equal(mgr2.getChat(activeChat.id).recovery?.status, "pending");
  assert.equal(mgr2.getChat(activeChat.id).members[0].status, "interrupted");
  assert.equal(mgr2.getChat(archivedChat.id).recovery, null);

  mgr2.startAutoRecovery({ immediate: true });
  await waitFor(() => recoveredCalls.length === 1 && mgr2.getChat(activeChat.id).recovery === null);

  assert.equal(recoveredCalls[0].chatId, activeChat.id);
  assert.equal(recoveredCalls[0].resumeConversationId, "conv-crash-777");
  assert.match(recoveredCalls[0].prompt, /排查线上 OOM 问题/);
});

test("Parallel activeDispatch rehydrates across restart and triggers moderator fan-in after remaining worker finishes", async (t) => {
  const dir = makeTempDir("wb-recovery-batch-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const firstFactory = createControllableSessionFactory(async ({ role, prompt, emitConversationId }) => {
    const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
    if (role === "moderator") {
      emitConversationId("conv-mod-batch");
      return (
        "已拆解并行分工。\n```group-actions\n" +
        JSON.stringify([
          {
            type: "allocate_roles",
            planTitle: "前后端并行交付",
            notifyOnAllDone: true,
            workers: [
              { role: "dev", label: "研发·前端", specialty: "UI", task: "FAST_FRONTEND_TASK" },
              { role: "dev", label: "研发·后端", specialty: "API", task: "SLOW_BACKEND_TASK" },
            ],
          },
        ]) +
        "\n```"
      );
    }
    if (ownCmd.includes("FAST_FRONTEND_TASK")) {
      emitConversationId("conv-fe-done");
      return "前端开发已完成";
    }
    emitConversationId("conv-be-interrupted");
    // Hang backend worker until graceful stop
    await new Promise(() => {});
  });

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: firstFactory,
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });

  const chat = mgr1.createChat({ title: "并行批次重启续传", defaultCwd: dir });
  await mgr1.sendOwnerMessage(chat.id, "请并行推进前后端需求");

  // Wait until frontend worker is done and backend worker is running with conversationId
  await waitFor(() => {
    const c = mgr1.getRawChat(chat.id);
    const tasks = c.activeDispatch?.tasks || [];
    const feTask = tasks.find((x) => x.memberLabel === "研发·前端");
    const beMember = c.members.find((m) => m.label === "研发·后端");
    return feTask?.status === "done" && beMember?.conversationId === "conv-be-interrupted";
  });

  await mgr1.stop();

  const resumedRoles = [];
  let fanInReceivedPrompt = "";
  const secondFactory = createControllableSessionFactory(async ({ role, prompt, resumeConversationId }) => {
    resumedRoles.push({ role, resumeConversationId });
    if (role === "dev") {
      return "后端断点续传完成，接口已联调通过";
    }
    if (role === "moderator") {
      fanInReceivedPrompt = prompt;
      return "前后端并行任务均已完成验收！";
    }
    return "ok";
  });

  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: secondFactory,
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 10 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());

  const beforeResume = mgr2.getChat(chat.id);
  assert.equal(beforeResume.activeDispatch?.status, "running");
  assert.equal(beforeResume.activeDispatch?.notifyOnAllDone, true);
  assert.equal(
    beforeResume.activeDispatch.tasks.find((x) => x.memberLabel === "研发·前端")?.status,
    "done",
  );
  assert.equal(
    beforeResume.activeDispatch.tasks.find((x) => x.memberLabel === "研发·后端")?.status,
    "running",
  );
  assert.equal(beforeResume.recovery?.members?.length, 1);
  assert.equal(beforeResume.recovery?.members[0].memberLabel, "研发·后端");

  mgr2.startAutoRecovery({ immediate: true });

  await waitFor(() => Boolean(fanInReceivedPrompt) && mgr2.getChat(chat.id).activeDispatch?.status === "completed");

  // Only backend dev and then moderator fan-in should have executed (frontend was already done)
  assert.equal(resumedRoles.filter((r) => r.role === "dev").length, 1);
  assert.equal(resumedRoles[0].resumeConversationId, "conv-be-interrupted");
  assert.match(fanInReceivedPrompt, /并行分工批次汇总：前后端并行交付/);
  assert.match(fanInReceivedPrompt, /前端开发已完成/);
  assert.match(fanInReceivedPrompt, /后端断点续传完成/);
});

test("maxAutoResumeAttempts circuit-breaker pauses recovery after limit is reached", async (t) => {
  const dir = makeTempDir("wb-recovery-maxattempts-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const hangFactory = createControllableSessionFactory(async ({ emitConversationId }) => {
    emitConversationId("conv-loop-1");
    await new Promise(() => {});
  });

  // Initial run interrupted by stop
  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: hangFactory,
    config: { zombieSweepIntervalMs: 0, maxAutoResumeAttempts: 2 },
    logger: makeSilentLogger(),
  });
  const chat = mgr1.createChat({ title: "熔断测试", defaultCwd: dir });
  void mgr1.sendOwnerMessage(chat.id, "会反复中断的任务").catch(() => {});
  await waitFor(() => mgr1.getRawChat(chat.id).members[0].conversationId === "conv-loop-1");
  await mgr1.stop();

  // Attempt 1 auto-resume -> interrupted again
  let attemptsExecuted = 0;
  const makeRetryMgr = () =>
    new CollabChatManager({
      rootDir: dir,
      sessionFactory: createControllableSessionFactory(async () => {
        attemptsExecuted += 1;
        await new Promise(() => {});
      }),
      config: { zombieSweepIntervalMs: 0, maxAutoResumeAttempts: 2, recoveryStartupDelayMs: 0 },
      logger: makeSilentLogger(),
    });

  const mgr2 = makeRetryMgr();
  mgr2.startAutoRecovery({ immediate: true });
  await waitFor(() => attemptsExecuted === 1);
  await mgr2.stop();

  // Attempt 2 auto-resume -> interrupted again
  const mgr3 = makeRetryMgr();
  mgr3.startAutoRecovery({ immediate: true });
  await waitFor(() => attemptsExecuted === 2);
  await mgr3.stop();

  // 3rd boot -> circuit breaker must pause without launching a 3rd automatic attempt
  const mgr4 = makeRetryMgr();
  t.after(() => mgr4.stop());
  const res = mgr4.startAutoRecovery({ immediate: true });
  assert.deepEqual(res.scheduledChatIds, []);
  assert.deepEqual(res.pausedChatIds, [chat.id]);
  assert.equal(attemptsExecuted, 2);

  const apiChat = mgr4.getChat(chat.id);
  assert.equal(apiChat.recovery?.status, "paused");
  assert.equal(apiChat.recovery?.attempts, 2);
  assert.equal(apiChat.recovery?.maxAttempts, 2);
  assert.match(apiChat.recovery?.pauseReason || "", /上限|熔断/);
});

test("recoveryMaxAgeMs expiration and autoResumeOnStartup=false both pause auto-recovery", async (t) => {
  const dir = makeTempDir("wb-recovery-age-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ emitConversationId }) => {
      emitConversationId("conv-stale-1");
      await new Promise(() => {});
    }),
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });
  const chat = mgr1.createChat({ title: "过期断点测试", defaultCwd: dir });
  void mgr1.sendOwnerMessage(chat.id, "很久以前的任务").catch(() => {});
  await waitFor(() => mgr1.getRawChat(chat.id).members[0].conversationId === "conv-stale-1");
  await mgr1.stop();

  // Case A: autoResumeOnStartup=false pauses without executing
  let calls = 0;
  const mgrDisabled = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async () => {
      calls += 1;
      return "should not run";
    }),
    config: { zombieSweepIntervalMs: 0, autoResumeOnStartup: false },
    logger: makeSilentLogger(),
  });
  const resDisabled = mgrDisabled.startAutoRecovery({ immediate: true });
  assert.deepEqual(resDisabled.pausedChatIds, [chat.id]);
  assert.equal(calls, 0);
  const disabledChat = mgrDisabled.getChat(chat.id);
  assert.equal(disabledChat.recovery?.status, "paused");
  assert.equal(disabledChat.recovery?.autoResumeEnabled, false);
  await mgrDisabled.stop();

  // Reset status back to pending and backdate interruptedAt beyond 24h
  const chatFile = mgr1.getChatFilePath(chat.id);
  const raw = JSON.parse(fs.readFileSync(chatFile, "utf8"));
  raw.checkpoint.status = "pending";
  raw.checkpoint.pauseReason = "";
  raw.checkpoint.interruptedAt = Date.now() - 25 * 60 * 60 * 1000;
  raw.checkpoint.updatedAt = raw.checkpoint.interruptedAt;
  fs.writeFileSync(chatFile, JSON.stringify(raw, null, 2));

  // Case B: expired beyond recoveryMaxAgeMs pauses automatically
  const mgrExpired = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async () => {
      calls += 1;
      return "should not run";
    }),
    config: { zombieSweepIntervalMs: 0, autoResumeOnStartup: true, recoveryMaxAgeMs: 24 * 60 * 60 * 1000 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgrExpired.stop());

  const resExpired = mgrExpired.startAutoRecovery({ immediate: true });
  assert.deepEqual(resExpired.pausedChatIds, [chat.id]);
  assert.equal(calls, 0);
  const expiredChat = mgrExpired.getChat(chat.id);
  assert.equal(expiredChat.recovery?.status, "paused");
  assert.match(expiredChat.recovery?.pauseReason || "", /有效期|过期/);
});

test("Failed --resume automatically clears corrupted conversationId and falls back once with full context", async (t) => {
  const dir = makeTempDir("wb-recovery-fallback-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ emitConversationId, onProgress }) => {
      emitConversationId("conv-corrupted-999");
      onProgress({
        summary: "已修改核心文件",
        conversationId: "conv-corrupted-999",
        planSteps: [{ title: "改代码", status: "done" }, { title: "验证", status: "active" }],
        workLog: [{ id: "e1", kind: "tool", toolName: "edit_file", detail: "src/core.mjs", state: "done", stepIndex: 1 }],
      });
      await new Promise(() => {});
    }),
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });
  const chat = mgr1.createChat({ title: "降级重试测试", defaultCwd: dir });
  void mgr1.sendOwnerMessage(chat.id, "修复核心调度器死锁").catch(() => {});
  await waitFor(() => mgr1.getRawChat(chat.id).members[0].conversationId === "conv-corrupted-999");
  await mgr1.stop();

  const attempts = [];
  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId, prompt, emitConversationId }) => {
      attempts.push({ resumeConversationId, prompt });
      if (resumeConversationId === "conv-corrupted-999") {
        const err = new Error("session conversation not found on backend");
        err.streamError = true;
        throw err;
      }
      emitConversationId("conv-fresh-fallback-100");
      return "降级新会话已完成修复并验证通过";
    }),
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());

  mgr2.startAutoRecovery({ immediate: true });
  await waitFor(() => attempts.length === 2 && mgr2.getChat(chat.id).recovery === null);

  assert.equal(attempts[0].resumeConversationId, "conv-corrupted-999");
  assert.equal(attempts[1].resumeConversationId, "");
  assert.match(attempts[1].prompt, /降级为全新会话/);
  assert.match(attempts[1].prompt, /修复核心调度器死锁/);
  assert.match(attempts[1].prompt, /edit_file/);

  const finalChat = mgr2.getChat(chat.id);
  assert.equal(finalChat.members[0].conversationId, "conv-fresh-fallback-100");
  assert.equal(finalChat.members[0].status, "idle");
  assert.equal(
    finalChat.timeline.some((e) => e.meta?.eventType === "collab_recovery_resume_fallback"),
    true,
  );
  assert.equal(
    finalChat.timeline.some((e) => e.text.includes("降级新会话已完成修复并验证通过")),
    true,
  );
});

test("Admin REST API supports config recovery fields, manual POST /recovery/resume (resets attempts) and POST /recovery/discard", async (t) => {
  const dir = makeTempDir("wb-recovery-api-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      collab: {
        autoResumeOnStartup: false,
        recoveryStartupDelayMs: 50,
        maxAutoResumeAttempts: 2,
        recoveryMaxAgeMs: 86400000,
        zombieSweepIntervalMs: 0,
      },
    }),
  );

  // Seed two interrupted chats via an initial CollabChatManager graceful stop
  const seedMgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ role, emitConversationId }) => {
      if (role === "moderator") {
        emitConversationId("conv-api-seed");
        await new Promise(() => {});
      }
      await new Promise(() => {});
    }),
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });
  const chatToResume = seedMgr.createChat({ title: "手动恢复测试", defaultCwd: dir });
  const chatToDiscard = seedMgr.createChat({ title: "手动丢弃测试", defaultCwd: dir });
  const chatClean = seedMgr.createChat({ title: "无断点对话", defaultCwd: dir });
  void seedMgr.sendOwnerMessage(chatToResume.id, "继续执行手动恢复任务").catch(() => {});
  void seedMgr.sendOwnerMessage(chatToDiscard.id, "准备丢弃的任务").catch(() => {});
  await waitFor(
    () =>
      seedMgr.getRawChat(chatToResume.id).members[0].conversationId === "conv-api-seed" &&
      seedMgr.getRawChat(chatToDiscard.id).members[0].conversationId === "conv-api-seed",
  );
  await seedMgr.stop();

  // Simulate exhausted attempts on chatToResume & running activeDispatch on chatToDiscard
  const resumeFile = seedMgr.getChatFilePath(chatToResume.id);
  const resumeRaw = JSON.parse(fs.readFileSync(resumeFile, "utf8"));
  resumeRaw.checkpoint.attempts = 2;
  resumeRaw.checkpoint.inFlight[chatToResume.members[0].id].resumeAttempts = 2;
  fs.writeFileSync(resumeFile, JSON.stringify(resumeRaw, null, 2));

  const discardFile = seedMgr.getChatFilePath(chatToDiscard.id);
  const discardRaw = JSON.parse(fs.readFileSync(discardFile, "utf8"));
  discardRaw.activeDispatch = {
    id: "batch_discard_1",
    title: "待丢弃批次",
    reason: "",
    status: "running",
    createdBy: chatToDiscard.members[0].id,
    createdAt: Date.now(),
    completedAt: 0,
    notifyOnAllDone: true,
    tasks: [
      {
        taskId: "task_1",
        memberId: chatToDiscard.members[0].id,
        memberLabel: "主管理",
        role: "moderator",
        status: "running",
        startedAt: Date.now(),
        finishedAt: 0,
        resultSnippet: "",
      },
    ],
  };
  discardRaw.checkpoint.activeBatch = discardRaw.activeDispatch;
  fs.writeFileSync(discardFile, JSON.stringify(discardRaw, null, 2));

  const resumedPrompts = [];
  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    chatSessionFactory: createControllableSessionFactory(async ({ prompt }) => {
      resumedPrompts.push(prompt);
      return "手动恢复执行成功";
    }),
    logger: makeSilentLogger(),
  });
  t.after(() => admin.stop());

  await admin.start();
  const port = admin.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  // 1. Config GET & PUT expose and normalize recovery settings
  const cfgGet = await fetch(`${base}/api/config`).then((r) => r.json());
  assert.equal(cfgGet.ok, true);
  assert.equal(cfgGet.config.collab.autoResumeOnStartup, false);
  assert.equal(cfgGet.config.collab.recoveryStartupDelayMs, 50);
  assert.equal(cfgGet.config.collab.maxAutoResumeAttempts, 2);
  assert.equal(cfgGet.config.collab.recoveryMaxAgeMs, 86400000);

  const cfgPut = await fetch(`${base}/api/config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      config: {
        ...cfgGet.config,
        collab: {
          ...cfgGet.config.collab,
          autoResumeOnStartup: true,
          recoveryStartupDelayMs: 2500,
          maxAutoResumeAttempts: 3,
          recoveryMaxAgeMs: 3600000,
        },
      },
    }),
  }).then((r) => r.json());
  assert.equal(cfgPut.ok, true);
  assert.equal(cfgPut.config.collab.autoResumeOnStartup, true);
  assert.equal(cfgPut.config.collab.recoveryStartupDelayMs, 2500);
  assert.equal(cfgPut.config.collab.maxAutoResumeAttempts, 3);
  assert.equal(cfgPut.config.collab.recoveryMaxAgeMs, 3600000);

  // 2. Summary reflects 2 paused/pending chats
  const listRes = await fetch(`${base}/api/chats`).then((r) => r.json());
  assert.equal(listRes.summary.pendingRecoveryCount, 2);

  // 3. POST /recovery/resume on chat without checkpoint returns 400
  const noCpResp = await fetch(`${base}/api/chats/${encodeURIComponent(chatClean.id)}/recovery/resume`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(noCpResp.status, 400);
  const noCpBody = await noCpResp.json();
  assert.equal(noCpBody.ok, false);
  assert.ok(noCpBody.error);

  // 4. POST /recovery/resume on paused chat resets attempts and runs to completion
  const resumeResp = await fetch(`${base}/api/chats/${encodeURIComponent(chatToResume.id)}/recovery/resume`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(resumeResp.status, 200);
  const resumeBody = await resumeResp.json();
  assert.equal(resumeBody.ok, true);
  assert.equal(resumeBody.resumedCount, 1);

  await waitFor(() => admin.collabChats.getChat(chatToResume.id).recovery === null);
  assert.equal(resumedPrompts.length, 1);
  assert.match(resumedPrompts[0], /继续执行手动恢复任务/);

  // 5. POST /recovery/discard clears checkpoint, resets member to idle, aborts activeDispatch
  const discardResp = await fetch(`${base}/api/chats/${encodeURIComponent(chatToDiscard.id)}/recovery/discard`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "主人决定放弃旧任务" }),
  });
  assert.equal(discardResp.status, 200);
  const discardBody = await discardResp.json();
  assert.equal(discardBody.ok, true);
  assert.equal(discardBody.discarded, true);
  assert.equal(discardBody.chat.recovery, null);
  assert.equal(discardBody.chat.members[0].status, "idle");
  assert.equal(discardBody.chat.activeDispatch?.status, "aborted");
  assert.equal(discardBody.chat.activeDispatch?.tasks[0]?.status, "aborted");
  assert.equal(
    discardBody.chat.timeline.some((e) => e.meta?.eventType === "collab_recovery_discarded"),
    true,
  );
  assert.equal(admin.collabChats.getSummary().pendingRecoveryCount, 0);
});

test("Admin server start() automatically triggers startup recovery with observable resuming state and resumingCount", async (t) => {
  const dir = makeTempDir("wb-recovery-admin-auto-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      collab: {
        autoResumeOnStartup: true,
        recoveryStartupDelayMs: 30,
        maxAutoResumeAttempts: 2,
        recoveryMaxAgeMs: 86400000,
        zombieSweepIntervalMs: 0,
      },
    }),
  );

  // Seed interrupted chat
  const seedMgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ emitConversationId }) => {
      emitConversationId("conv-admin-auto-1");
      await new Promise(() => {});
    }),
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });
  const chat = seedMgr.createChat({ title: "启动自动恢复观察", defaultCwd: dir });
  void seedMgr.sendOwnerMessage(chat.id, "重启后自动继续完成部署检查").catch(() => {});
  await waitFor(() => seedMgr.getRawChat(chat.id).members[0].conversationId === "conv-admin-auto-1");
  await seedMgr.stop();

  let releaseResumedTurn = null;
  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    chatSessionFactory: createControllableSessionFactory(async () => {
      await new Promise((resolve) => {
        releaseResumedTurn = resolve;
      });
      return "部署检查全部通过";
    }),
    logger: makeSilentLogger(),
  });
  t.after(() => admin.stop());

  await admin.start();
  const base = `http://127.0.0.1:${admin.server.address().port}`;

  // Wait until startup auto-recovery enters resuming state
  await waitFor(() => releaseResumedTurn !== null);
  const during = await fetch(`${base}/api/chats`).then((r) => r.json());
  const duringChat = during.chats.find((c) => c.id === chat.id);
  assert.equal(duringChat.recovery?.status, "resuming");
  assert.equal(duringChat.recovery?.resumedAt > 0, true);
  assert.equal(during.summary.resumingCount, 1);
  assert.equal(during.summary.pendingRecoveryCount, 0);

  // Release resumed turn and confirm clean completion
  releaseResumedTurn();
  await waitFor(() => admin.collabChats.getChat(chat.id).recovery === null);
  const after = await fetch(`${base}/api/chats`).then((r) => r.json());
  assert.equal(after.summary.resumingCount, 0);
  assert.equal(after.summary.pendingRecoveryCount, 0);
});

test("Discarding recovery during resuming aborts active recovered turns, clears queues, and keeps activeDispatch aborted without fan-in", async (t) => {
  const dir = makeTempDir("wb-recovery-discard-resuming-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      collab: {
        autoResumeOnStartup: true,
        recoveryStartupDelayMs: 20,
        maxAutoResumeAttempts: 2,
        recoveryMaxAgeMs: 86400000,
        zombieSweepIntervalMs: 0,
      },
    }),
  );

  // Seed a parallel dispatch where frontend is done and backend is interrupted with a queued follow-up
  const seedMgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ role, prompt, emitConversationId }) => {
      const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
      if (role === "moderator") {
        emitConversationId("conv-mod-discard");
        return (
          "拆解并行任务。\n```group-actions\n" +
          JSON.stringify([
            {
              type: "allocate_roles",
              planTitle: "待丢弃并行批次",
              notifyOnAllDone: true,
              workers: [
                { role: "dev", label: "研发·前端", specialty: "UI", task: "FE_DONE_FAST" },
                { role: "dev", label: "研发·后端", specialty: "API", task: "BE_LONG_RUN" },
              ],
            },
          ]) +
          "\n```"
        );
      }
      if (ownCmd.includes("FE_DONE_FAST")) {
        emitConversationId("conv-fe-1");
        return "前端完成";
      }
      emitConversationId("conv-be-1");
      await new Promise(() => {});
    }),
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });

  const seeded = seedMgr.createChat({ title: "resuming丢弃测试", defaultCwd: dir });
  await seedMgr.sendOwnerMessage(seeded.id, "开始并行开发");
  await waitFor(() => {
    const c = seedMgr.getRawChat(seeded.id);
    const feTask = c.activeDispatch?.tasks?.find((x) => x.memberLabel === "研发·前端");
    const beMember = c.members.find((m) => m.label === "研发·后端");
    return feTask?.status === "done" && beMember?.conversationId === "conv-be-1";
  });

  const beMemberId = seedMgr.getRawChat(seeded.id).members.find((m) => m.label === "研发·后端").id;
  void seedMgr._enqueueMemberTurn(seeded.id, beMemberId, {
    triggerPrompt: "QUEUED_FOLLOWUP_SHOULD_NOT_RUN",
    fromLabel: "我",
  });
  await waitFor(() => (seedMgr.getRawChat(seeded.id).checkpoint?.queues?.[beMemberId] || []).length === 1);
  await seedMgr.stop();

  // Boot admin server so backend enters resuming state and stays in-flight
  const resumedPrompts = [];
  let abortedCount = 0;
  let modCallsAfterRestart = 0;
  const baseFactory = createControllableSessionFactory(async ({ role, prompt }) => {
    if (role === "moderator") {
      modCallsAfterRestart += 1;
      return "主管理不应被 fan-in 唤醒";
    }
    resumedPrompts.push(prompt);
    await new Promise(() => {});
  });
  const trackingFactory = (opts) => {
    const sess = baseFactory(opts);
    const origAbort = sess.abortTurn.bind(sess);
    sess.abortTurn = async (reason) => {
      abortedCount += 1;
      return origAbort(reason);
    };
    return sess;
  };

  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    chatSessionFactory: trackingFactory,
    logger: makeSilentLogger(),
  });
  t.after(() => admin.stop());

  await admin.start();
  const base = `http://127.0.0.1:${admin.server.address().port}`;

  // Wait until backend recovered turn is actively in-flight (status === resuming)
  await waitFor(() => resumedPrompts.length === 1 && admin.collabChats.getChat(seeded.id).recovery?.status === "resuming");

  // Discard while resuming
  const resp = await fetch(`${base}/api/chats/${encodeURIComponent(seeded.id)}/recovery/discard`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "用户取消恢复" }),
  });
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.ok, true);
  assert.equal(body.discarded, true);
  assert.equal(body.chat.recovery, null);
  assert.equal(body.chat.activeDispatch?.status, "aborted");
  assert.equal(
    body.chat.activeDispatch?.tasks?.find((x) => x.memberLabel === "研发·前端")?.status,
    "done",
  );
  assert.equal(
    body.chat.activeDispatch?.tasks?.find((x) => x.memberLabel === "研发·后端")?.status,
    "aborted",
  );

  // Give microtasks/timers a moment to confirm queued follow-up never runs and moderator is never woken
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(abortedCount, 1, "active resuming session must be aborted");
  assert.equal(resumedPrompts.length, 1, "queued follow-up must be cleared and never executed");
  assert.equal(modCallsAfterRestart, 0, "discarding must not trigger batch fan-in to moderator");
  const finalChat = admin.collabChats.getChat(seeded.id);
  const finalBe = finalChat.members.find((m) => m.id === beMemberId);
  assert.equal(finalBe.status, "idle");
  assert.equal(finalBe.runtime.busy, false);
  assert.equal(finalBe.runtime.pendingCount, 0);
  assert.equal(admin.collabChats.getRawChat(seeded.id).checkpoint, null);
  const onDisk = JSON.parse(fs.readFileSync(admin.collabChats.getChatFilePath(seeded.id), "utf8"));
  assert.equal(onDisk.checkpoint, null);
});

test("sweepZombieBusyMembers clears checkpoint.inFlight so reset zombie tasks never resurrect on restart", async (t) => {
  const dir = makeTempDir("wb-recovery-zombie-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async () => "ok"),
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });

  const chat = mgr1.createChat({ title: "僵尸复位清理断点", defaultCwd: dir });
  const mod = mgr1.getRawChat(chat.id).members[0];
  const rawChat = mgr1.getRawChat(chat.id);
  const key = mgr1._runtimeKey(chat.id, mod.id);

  // Simulate a wedged zombie busy member with a persisted inFlight checkpoint and no drain loop
  mod.status = "running";
  mod.conversationId = "conv-zombie-404";
  const rt = mgr1._getRuntime(chat.id, mod.id);
  rt.busy = true;
  rt.inTurn = true;
  rt.startedAt = Date.now() - 60_000;
  rt.lastProgressAt = rt.startedAt;
  mgr1._setCheckpointInFlight(
    rawChat,
    mod,
    { triggerPrompt: "僵尸卡死任务", fromLabel: "我" },
    { startedAt: rt.startedAt, lastActivity: "卡死在某个步骤" },
  );
  mgr1._persistChat(rawChat);

  const beforeDisk = JSON.parse(fs.readFileSync(mgr1.getChatFilePath(chat.id), "utf8"));
  assert.ok(beforeDisk.checkpoint?.inFlight?.[mod.id]);

  // Run zombie watchdog sweep
  const recovered = mgr1.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(recovered.length, 1);
  assert.equal(mgr1.getRawChat(chat.id).members[0].status, "error");
  assert.equal(mgr1.getRawChat(chat.id).checkpoint, null);

  const afterDisk = JSON.parse(fs.readFileSync(mgr1.getChatFilePath(chat.id), "utf8"));
  assert.equal(afterDisk.checkpoint, null);
  await mgr1.stop();

  // Restart manager from disk: reset zombie must NOT resurrect as pending recovery
  let calls = 0;
  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async () => {
      calls += 1;
      return "should not resurrect";
    }),
    config: { zombieSweepIntervalMs: 0, autoResumeOnStartup: true, recoveryStartupDelayMs: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());

  assert.equal(mgr2.getChat(chat.id).recovery, null);
  assert.equal(mgr2.getChat(chat.id).members[0].status, "error");
  const sched = mgr2.startAutoRecovery({ immediate: true });
  assert.deepEqual(sched.scheduledChatIds, []);
  assert.equal(calls, 0);
});

test("Sending a new message to member A preserves paused/pending recovery when member B only has checkpoint.queues[B]", async (t) => {
  const dir = makeTempDir("wb-recovery-queue-only-sibling-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Create chat with moderator (A) and dev (B), then persist a paused checkpoint where only B has queued items
  const seedMgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async () => "ok"),
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });
  const created = seedMgr.createChat({
    title: "仅队列中断保护测试",
    defaultCwd: dir,
    initialRoles: [{ role: "dev", label: "研发·B" }],
  });
  const modId = created.members.find((m) => m.role === "moderator").id;
  const devId = created.members.find((m) => m.role === "dev").id;
  const chatFile = seedMgr.getChatFilePath(created.id);
  await seedMgr.stop();

  const onDisk = JSON.parse(fs.readFileSync(chatFile, "utf8"));
  onDisk.checkpoint = {
    version: 1,
    status: "paused",
    reason: "应用关闭或重启导致任务中断",
    pauseReason: "自动恢复已关闭，等待手动继续",
    interruptedAt: Date.now() - 1000,
    updatedAt: Date.now() - 1000,
    resumedAt: 0,
    attempts: 0,
    inFlight: {},
    queues: {
      [devId]: [
        {
          triggerPrompt: "MEMBER_B_INTERRUPTED_QUEUED_TASK",
          fromLabel: "我",
          queuedAt: Date.now() - 2000,
          snippet: "MEMBER_B_INTERRUPTED_QUEUED_TASK",
        },
      ],
    },
    activeBatch: null,
    resumingMemberIds: [],
    lastRecovery: null,
  };
  fs.writeFileSync(chatFile, JSON.stringify(onDisk, null, 2));

  let releaseMemberA = null;
  const executed = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ memberId, prompt }) => {
      executed.push({ memberId, prompt });
      if (memberId === modId) {
        await new Promise((resolve) => {
          releaseMemberA = resolve;
        });
        return "成员 A 新任务已完成";
      }
      return "成员 B 队列断点恢复完成";
    }),
    config: { zombieSweepIntervalMs: 0, autoResumeOnStartup: false },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  // Loaded state: B is interrupted and chat.recovery is paused
  const initialApi = mgr.getChat(created.id);
  assert.equal(initialApi.recovery?.status, "paused");
  assert.equal(initialApi.members.find((m) => m.id === devId)?.status, "interrupted");

  // Send a brand-new message to member A (moderator)
  const msgA = mgr.sendOwnerMessage(created.id, "给主管理的新消息");
  await waitFor(() => releaseMemberA !== null);

  // While A is running, recovery must stay paused and expose only B (not A)
  const duringA = mgr.getChat(created.id);
  assert.equal(duringA.recovery?.status, "paused");
  assert.equal(duringA.recovery?.totalQueued, 1);
  assert.deepEqual(
    duringA.recovery?.members?.map((m) => m.memberId),
    [devId],
  );
  assert.equal(duringA.members.find((m) => m.id === devId)?.status, "interrupted");

  // Complete A's turn: recovery must STILL remain paused for B
  releaseMemberA();
  await msgA;
  const afterA = mgr.getChat(created.id);
  assert.equal(afterA.recovery?.status, "paused");
  assert.equal(afterA.recovery?.totalQueued, 1);
  assert.equal(afterA.members.find((m) => m.id === devId)?.status, "interrupted");

  // Manual resume now restores B's queued task and clears recovery cleanly
  const resumeRes = await mgr.resumeChatRecovery(created.id, { manual: true });
  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.resumedCount, 1);
  await waitFor(() => mgr.getChat(created.id).recovery === null);

  const bCall = executed.find((x) => x.memberId === devId);
  assert.ok(bCall);
  assert.match(bCall.prompt, /MEMBER_B_INTERRUPTED_QUEUED_TASK/);
  assert.equal(mgr.getChat(created.id).members.find((m) => m.id === devId)?.status, "idle");
});

test("Two concurrent parallel batches survive restart via checkpoint.activeBatches and both trigger moderator fan-in", async (t) => {
  const dir = makeTempDir("wb-recovery-multi-batch-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const firstFactory = createControllableSessionFactory(async ({ role, prompt, emitConversationId }) => {
    const ownCmd = (prompt.split("=== 来自").pop() || prompt).split("【你的具体任务】").pop() || prompt;
    if (role === "moderator") {
      emitConversationId("conv-mod-multi");
      if (ownCmd.includes("[WAVE_1]")) {
        return (
          "启动波次一。\n```group-actions\n" +
          JSON.stringify([
            {
              type: "allocate_roles",
              planTitle: "波次一·后端",
              notifyOnAllDone: true,
              workers: [{ role: "dev", label: "研发·波次一", specialty: "后端", task: "WAVE1_WORK" }],
            },
          ]) +
          "\n```"
        );
      }
      if (ownCmd.includes("[WAVE_2]")) {
        return (
          "启动波次二。\n```group-actions\n" +
          JSON.stringify([
            {
              type: "allocate_roles",
              planTitle: "波次二·前端",
              notifyOnAllDone: true,
              workers: [{ role: "dev", label: "研发·波次二", specialty: "前端", task: "WAVE2_WORK" }],
            },
          ]) +
          "\n```"
        );
      }
      return "收到";
    }
    if (ownCmd.includes("WAVE1_WORK")) {
      emitConversationId("conv-wave1-worker");
      await new Promise(() => {});
    }
    emitConversationId("conv-wave2-worker");
    await new Promise(() => {});
  });

  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: firstFactory,
    config: { zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });

  const chat = mgr1.createChat({ title: "双批次重启续传", defaultCwd: dir });
  await mgr1.sendOwnerMessage(chat.id, "[WAVE_1]");
  await waitFor(() => mgr1.getRawChat(chat.id).members.find((m) => m.label === "研发·波次一")?.conversationId === "conv-wave1-worker");

  // Owner triggers Wave 2 while Wave 1 is still running -> Wave 1 is NOT superseded
  await mgr1.sendOwnerMessage(chat.id, "[WAVE_2]");
  await waitFor(() => mgr1.getRawChat(chat.id).members.find((m) => m.label === "研发·波次二")?.conversationId === "conv-wave2-worker");
  assert.equal(mgr1.getRawChat(chat.id).checkpoint?.activeBatches?.length, 2);

  await mgr1.stop();

  const fanInPrompts = [];
  const secondFactory = createControllableSessionFactory(async ({ role, prompt }) => {
    if (role === "moderator") {
      fanInPrompts.push(prompt);
      return "验收通过";
    }
    const ownTask = prompt.split("【你的具体任务】").pop() || prompt;
    if (ownTask.includes("WAVE1_WORK")) return "波次一续传完成";
    if (ownTask.includes("WAVE2_WORK")) return "波次二续传完成";
    return "ok";
  });

  const mgr2 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: secondFactory,
    config: { zombieSweepIntervalMs: 0, recoveryStartupDelayMs: 10 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr2.stop());

  assert.equal(mgr2.getRawChat(chat.id).checkpoint?.activeBatches?.length, 2);
  mgr2.startAutoRecovery({ immediate: true });

  await waitFor(
    () =>
      fanInPrompts.some((p) => p.includes("并行分工批次汇总：波次一·后端")) &&
      fanInPrompts.some((p) => p.includes("并行分工批次汇总：波次二·前端")),
  );
  assert.ok(fanInPrompts.some((p) => p.includes("波次一续传完成")));
  assert.ok(fanInPrompts.some((p) => p.includes("波次二续传完成")));
});
