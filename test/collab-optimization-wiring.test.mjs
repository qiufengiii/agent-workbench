import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CollabChatManager,
  buildRoleSystemPrompt,
  extractGroupActionsFromText,
} from "../src/collab-chat-manager.mjs";
import { inspectTurnCompletion } from "../src/turn-completion-guard.mjs";
import { SessionPoolManager } from "../src/runtime/session-pool-manager.mjs";
import { AsyncCheckpointScheduler } from "../src/transport/async-checkpoint.mjs";
import { PerfMetricsCollector } from "../src/transport/perf-metrics.mjs";

function makeTempDir(prefix = "wb-opt-wiring-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

async function waitFor(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("Timed out waiting for condition");
}

function createFakeSessionFactory(handler) {
  const sessions = [];
  const factory = (opts) => {
    const sess = {
      opts,
      alive: true,
      conversationId: opts.resumeConversationId || "",
      prompts: [],
      async sendTurn(prompt, _timeout, turnOpts = {}) {
        sess.prompts.push(prompt);
        const res = await handler({ prompt, opts, sess, turnOpts });
        if (res?.conversation_id) {
          sess.conversationId = res.conversation_id;
          turnOpts.onConversationId?.(res.conversation_id);
        }
        return res;
      },
      async abortTurn() {
        sess.alive = false;
      },
      close() {
        sess.alive = false;
      },
      async closeAndWait() {
        sess.alive = false;
      },
    };
    sessions.push(sess);
    return sess;
  };
  factory.sessions = sessions;
  return factory;
}

test("1 & 2. Layered prompt compilation, on-demand incremental L1 packs, hash-diff delta snapshots, and legacyFullPrompt fallback", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const promptsByRole = { moderator: [], dev: [] };
  const sessionFactory = createFakeSessionFactory(({ prompt, opts }) => {
    promptsByRole[opts.role]?.push(prompt);
    return { conversation_id: `conv_${opts.memberId}`, response: "已收到并处理完成。", workLog: [] };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "分层Prompt与增量快照测试", defaultCwd: tmpDir, initialRoles: ["dev"] });

  // Turn 1 (plain Q&A to moderator): L0 kernel only, no browser/automation/MR L1 bloat
  await mgr.sendOwnerMessage(chat.id, "Node 22 原生 ESM 有什么优势？");
  assert.equal(promptsByRole.moderator.length, 1);
  const p1 = promptsByRole.moderator[0];
  assert.match(p1, /按需能力/);
  assert.equal(p1.includes("WORKBENCH_BROWSER_CTL"), false);
  assert.equal(p1.includes("create_automation"), false);
  assert.match(p1, /=== 当前协作群状态与增量消息 ===/);

  // Turn 2 (plain follow-up): no new L1 packs; static header/members skipped in snapshot
  await mgr.sendOwnerMessage(chat.id, "谢谢，继续保持简洁");
  assert.equal(promptsByRole.moderator.length, 2);
  const p2 = promptsByRole.moderator[1];
  assert.equal(p2.includes("按需补注能力协议"), false);
  assert.equal(p2.includes("[协作对话] title="), false);
  assert.equal(p2.includes("[成员 ("), false);

  // Turn 3 (first time mentioning browser + automation on warm session): incremental L1 packs injected once
  await mgr.sendOwnerMessage(chat.id, "打开浏览器截屏检查报错，并设一个每天早上9点的定时任务");
  assert.equal(promptsByRole.moderator.length, 3);
  const p3 = promptsByRole.moderator[2];
  assert.match(p3, /按需补注能力协议/);
  assert.match(p3, /WORKBENCH_BROWSER_CTL/);
  assert.match(p3, /create_automation/);

  // Turn 4 (mentioning browser + automation again): NEVER re-injected
  await mgr.sendOwnerMessage(chat.id, "再截屏确认一次定时任务");
  assert.equal(promptsByRole.moderator.length, 4);
  const p4 = promptsByRole.moderator[3];
  assert.equal(p4.includes("WORKBENCH_BROWSER_CTL"), false);
  assert.equal(p4.includes("create_automation"), false);

  // Verify delta stats & perf summary recorded prompt token savings
  const deltaStats = mgr.getContextDeltaStats();
  assert.ok(deltaStats.fullSnapshots >= 1);
  assert.ok(deltaStats.deltaSnapshots >= 3);
  assert.ok(deltaStats.estimatedTokensSaved > 0);
  assert.ok(deltaStats.hitRatePct >= 80);

  const perf = mgr.getPerfSummary();
  assert.equal(perf.count, 4);
  assert.ok(perf.promptTokens.savedPct >= 75, `expected >=75% prompt savings, got ${perf.promptTokens.savedPct}%`);

  // Reset member context clears injected capability packs & context delta cache -> next turn re-primes cleanly
  const mod = chat.members.find((m) => m.role === "moderator");
  await mgr.resetMemberContext(chat.id, mod.id);
  const key = mgr._runtimeKey(chat.id, mod.id);
  assert.equal(mgr._injectedCapabilityPacks.has(key), false);

  await mgr.sendOwnerMessage(chat.id, "打开浏览器排查登录页");
  const p5 = promptsByRole.moderator[4];
  assert.match(p5, /WORKBENCH_BROWSER_CTL/);
  assert.match(p5, /\[协作对话\] title=/);

  // Verify buildRoleSystemPrompt supports compactMode default with triggerPrompt & legacyFullPrompt fallback
  const compactStr = buildRoleSystemPrompt(mgr.getRawChat(chat.id), mod, { triggerPrompt: "写一个纯函数" });
  const legacyStr = buildRoleSystemPrompt(mgr.getRawChat(chat.id), mod, {
    triggerPrompt: "写一个纯函数",
    config: { legacyFullPrompt: true },
  });
  assert.ok(compactStr.length < legacyStr.length * 0.35);
  assert.match(compactStr, /防幻觉/);
  assert.match(legacyStr, /反偷懒与防幻觉铁律/);
  assert.match(legacyStr, /WORKBENCH_BROWSER_CTL/);

  // Delete chat resets tracker cache for chat
  await mgr.deleteChat(chat.id);
  assert.equal(mgr.getContextDeltaStats().trackedKeys, 0);
});

test("11. CollabChatManager passes effective permissionMode to inspectTurnCompletion so readonly chats skip lazy-deferral retries", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let devTurns = 0;
  const sessionFactory = createFakeSessionFactory(() => {
    devTurns += 1;
    return {
      conversation_id: "conv_ro_dev",
      response: "当前方案供参考，其余文件请自行修改。",
      workLog: [],
    };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 2 },
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({
    title: "只读模式防误拦测试",
    defaultCwd: tmpDir,
    permissionMode: "readonly",
    initialRoles: ["dev"],
  });
  await mgr.sendOwnerMessage(chat.id, "@研发 分析一下修改建议");
  assert.equal(devTurns, 1, "readonly chat must NOT trigger lazy-deferral auto-retry");
  const dev = mgr.getChat(chat.id).members.find((m) => m.role === "dev");
  assert.equal(dev.runtime.verification.status, "passed");
  assert.equal(dev.runtime.verification.attempts, 0);

  // Plan mode on a full_auto chat must also skip lazy-deferral retries
  const planChat = mgr.createChat({
    title: "Plan模式防误拦测试",
    defaultCwd: tmpDir,
    permissionMode: "full_auto",
    initialRoles: ["dev"],
  });
  devTurns = 0;
  await mgr.sendOwnerMessage(planChat.id, "@研发 输出改造方案", { mode: "plan" });
  assert.equal(devTurns, 1, "plan mode turn must NOT trigger lazy-deferral auto-retry");
  const planDev = mgr.getChat(planChat.id).members.find((m) => m.role === "dev");
  assert.equal(planDev.runtime.verification.status, "passed");
  assert.equal(planDev.runtime.verification.attempts, 0);
});

test("3. Fast routing model tiering honors autoModelTiering, never overrides locked member.model, and keeps single-worker wrapup enabled unless opted out", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const usedModels = [];
  let modCalls = 0;
  let devCalls = 0;
  const sessionFactory = createFakeSessionFactory(({ opts, prompt }) => {
    usedModels.push({ role: opts.role, memberId: opts.memberId, model: opts.model, effort: opts.effort });
    if (opts.role === "moderator") {
      modCalls += 1;
      if (prompt.includes("触发单工快通")) {
        return {
          conversation_id: "conv_mod",
          response:
            '派单个研发完成微调。\n```group-actions\n[{"type":"allocate_roles","planTitle":"单点微调","workers":[{"role":"dev","label":"研发·单点","task":"修复 src/util.mjs 空值判断"}]}]\n```',
        };
      }
      if (prompt.includes("触发显式静默单工")) {
        return {
          conversation_id: "conv_mod",
          response:
            '派单个研发且显式关闭汇总。\n```group-actions\n[{"type":"allocate_roles","planTitle":"显式静默单点","notifyOnAllDone":false,"workers":[{"role":"dev","label":"研发·静默","task":"后台整理日志"}]}]\n```',
        };
      }
      if (prompt.includes("触发双工并行")) {
        return {
          conversation_id: "conv_mod",
          response:
            '并行派 2 个研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"双路并行","workers":[{"role":"dev","label":"研发·A","ownedPaths":["a.mjs"],"task":"实现 A"},{"role":"dev","label":"研发·B","ownedPaths":["b.mjs"],"task":"实现 B"}]}]\n```',
        };
      }
      return { conversation_id: "conv_mod", response: "主管理已汇总处理。" };
    }
    devCalls += 1;
    return { conversation_id: `conv_${opts.memberId}`, response: "已完成修改并跑通单测。" };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0, autoModelTiering: true },
    getRawConfig: () => ({ autoModelTiering: true }),
  });
  t.after(() => mgr.stop());

  // Chat A: unlocked moderator + locked dev
  const chatA = mgr.createChat({
    title: "分层模型与锁定测试",
    defaultCwd: tmpDir,
    initialRoles: [{ role: "dev", label: "研发·锁定", model: "claude-opus-4-1", effort: "high" }],
  });

  // Trivial Q&A -> unlocked moderator automatically uses fast tier (gemini-2.5-flash / low)
  await mgr.sendOwnerMessage(chatA.id, "ESM 和 CJS 有什么区别？");
  assert.equal(usedModels[0].role, "moderator");
  assert.equal(usedModels[0].model, "gemini-2.5-flash");
  assert.equal(usedModels[0].effort, "low");

  // Locked dev -> user-selected model is NEVER overridden even under autoModelTiering
  await mgr.sendOwnerMessage(chatA.id, "@研发·锁定 解释一下这段函数含义？");
  assert.equal(usedModels[1].role, "dev");
  assert.equal(usedModels[1].model, "claude-opus-4-1");
  assert.equal(usedModels[1].effort, "high");

  // Chat B: single-worker allocate_roles MUST wake moderator by default (worker replies live in right drawer)
  const chatB = mgr.createChat({ title: "单工回流测试", defaultCwd: tmpDir });
  const modBeforeSingle = modCalls;
  const devBeforeSingle = devCalls;
  await mgr.sendOwnerMessage(chatB.id, "触发单工快通");
  await waitFor(
    () =>
      devCalls > devBeforeSingle &&
      mgr.getRawChat(chatB.id)?.activeDispatch?.status === "completed" &&
      modCalls >= modBeforeSingle + 2,
  );
  assert.equal(mgr.getRawChat(chatB.id).activeDispatch.fastPathWrapupSkipped, undefined);
  assert.equal(modCalls, modBeforeSingle + 2, "single-worker allocate_roles must reflow to moderator by default");

  // Explicit notifyOnAllDone: false MUST still suppress moderator wrap-up
  const modBeforeSilent = modCalls;
  const devBeforeSilent = devCalls;
  await mgr.sendOwnerMessage(chatB.id, "触发显式静默单工");
  await waitFor(
    () =>
      devCalls > devBeforeSilent &&
      mgr.getRawChat(chatB.id)?.activeDispatch?.title === "显式静默单点" &&
      mgr.getRawChat(chatB.id)?.activeDispatch?.status === "completed",
  );
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(modCalls, modBeforeSilent + 1, "explicit notifyOnAllDone=false must still skip moderator wrap-up");

  // Multi-worker allocate_roles MUST still fan-in to moderator
  const modBeforeDual = modCalls;
  await mgr.sendOwnerMessage(chatB.id, "触发双工并行");
  await waitFor(() => modCalls >= modBeforeDual + 2);
  assert.equal(mgr.getRawChat(chatB.id).activeDispatch.fastPathWrapupSkipped, undefined);
});

test("4. SessionPoolManager wiring: hintWarmWorkspace, allocate_roles prewarmBurst, providerRegistry passthrough, and shutdown", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const spawnedProfiles = [];
  const pool = new SessionPoolManager({
    maxWarmSessions: 4,
    maxStandbyPerProfile: 4,
    maxTotalProcesses: 8,
    sweepIntervalMs: 0,
    defaultFactory: (profile) => {
      spawnedProfiles.push(profile);
      let alive = true;
      return {
        provider: profile.provider,
        get alive() {
          return alive;
        },
        ready: true,
        supportsPersistent: true,
        conversationId: "",
        close() {
          alive = false;
        },
        async closeAndWait() {
          alive = false;
        },
      };
    },
  });
  t.after(() => pool.shutdown());

  let providerRunReceivedPool = null;
  let providerRunReceivedAddDirs = null;
  let providerRunReceivedBin = "";
  const fakeProviderRegistry = {
    async run(opts) {
      providerRunReceivedPool = opts.sessionPoolManager || null;
      providerRunReceivedAddDirs = opts.addDirs;
      providerRunReceivedBin = String(opts.bin || "");
      return {
        conversationId: "claude_conv_1",
        response: "Claude 外部引擎响应完成",
        workLog: [],
        hitType: "standby",
        acquireMs: 1.5,
      };
    },
  };

  const sessionFactory = createFakeSessionFactory(({ opts, prompt }) => {
    if (opts.role === "moderator" && prompt.includes("触发并行预热")) {
      return {
        conversation_id: "conv_mod",
        response:
          '开始并行研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"并行预热测试","notifyOnAllDone":false,"workers":[{"role":"dev","label":"研发·1","ownedPaths":["a.mjs"],"task":"任务1"},{"role":"dev","label":"研发·2","ownedPaths":["b.mjs"],"task":"任务2"}]}]\n```',
      };
    }
    return { conversation_id: `conv_${opts.memberId}`, response: "任务完成" };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    sessionPoolManager: pool,
    providerRegistry: fakeProviderRegistry,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  t.after(() => mgr.stop());

  // 1) hintWarmWorkspace prewarms standby profile
  const warmRes = await mgr.hintWarmWorkspace({ cwd: tmpDir, provider: "agy", model: "gemini-2.5-pro", count: 1 });
  assert.equal(warmRes.ok, true);
  assert.equal(warmRes.skipped, false);
  assert.equal(warmRes.spawned, 1);
  assert.equal(mgr.getPoolStats().standbyCount, 1);

  // 2) allocate_roles triggers prewarmBurst(profile, 2) for 2 new dev workers
  const chat = mgr.createChat({ title: "池预热与透传测试", defaultCwd: tmpDir });
  const spawnedBeforeBurst = spawnedProfiles.length;
  await mgr.sendOwnerMessage(chat.id, "触发并行预热");
  await waitFor(() => spawnedProfiles.length >= spawnedBeforeBurst + 2);
  assert.ok(spawnedProfiles.length >= spawnedBeforeBurst + 2);

  // 3) External provider run receives sessionPoolManager, addDirs, and canonical bin passthrough
  const claudeChat = mgr.createChat({ title: "外部引擎透传", defaultCwd: tmpDir, provider: "claude" });
  await mgr.sendOwnerMessage(claudeChat.id, "测试外部引擎");
  assert.equal(providerRunReceivedPool, pool);
  assert.ok(Array.isArray(providerRunReceivedAddDirs), "providerRegistry.run must receive addDirs array");
  assert.ok(providerRunReceivedBin.length > 0, "providerRegistry.run must receive canonical bin");

  // 4) Mock sessionFactory without explicit sessionPoolManager safely no-ops hintWarmWorkspace
  const isolatedMgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  t.after(() => isolatedMgr.stop());
  const noopRes = await isolatedMgr.hintWarmWorkspace({ cwd: tmpDir });
  assert.equal(noopRes.ok, true);
  assert.equal(noopRes.skipped, true);
  assert.equal(isolatedMgr.getPoolStats(), null);

  // 5) Built-in pool & scheduler are cleanly shut down on stop()/dispose()
  const prodLikeMgr = new CollabChatManager({
    rootDir: tmpDir,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  assert.ok(prodLikeMgr.sessionPoolManager instanceof SessionPoolManager);
  assert.ok(prodLikeMgr.asyncCheckpointScheduler instanceof AsyncCheckpointScheduler);
  await prodLikeMgr.dispose();
  assert.equal(prodLikeMgr.getPoolStats().closed, true);
  assert.equal(prodLikeMgr.getCheckpointStats().disposed, true);
});

test("5. Non-blocking async pre-turn checkpoint never blocks sendTurn, backfills checkpointId, skips trivial/readonly, and waits on rewindChat", async (t) => {
  const tmpDir = makeTempDir();
  const gitDir = path.join(tmpDir, "repo");
  fs.mkdirSync(path.join(gitDir, ".git"), { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const eventsOrder = [];
  let releaseSnapshot = null;
  let captureCount = 0;
  const savedCheckpoints = new Map();

  const mockCheckpointManager = {
    async captureSnapshot(args) {
      captureCount += 1;
      eventsOrder.push("cp_start");
      await new Promise((resolve) => {
        releaseSnapshot = resolve;
      });
      const cp = {
        id: `cp_async_${captureCount}`,
        isGitRepo: true,
        memberId: args.memberId,
        memberLabel: args.memberLabel,
        messageId: args.messageId,
        summary: args.summary,
        branch: "main",
        changedFilesCount: 1,
        canRewind: true,
        createdAt: Date.now(),
      };
      savedCheckpoints.set(cp.id, cp);
      eventsOrder.push("cp_done");
      return cp;
    },
    getCheckpoint(_chatId, id) {
      return savedCheckpoints.get(id) || null;
    },
    listCheckpoints() {
      return [...savedCheckpoints.values()];
    },
    async rewindCode(_chatId, id) {
      eventsOrder.push(`rewind_${id}`);
      return { backupCheckpoint: { id: "cp_backup_1" } };
    },
    pruneChat() {},
  };

  const sessionFactory = createFakeSessionFactory(() => {
    eventsOrder.push("sendTurn_started");
    return { conversation_id: "conv_dev", response: "修改完成。" };
  });

  const scheduler = new AsyncCheckpointScheduler({ skipWhenClean: false });
  t.after(() => scheduler.dispose());

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    checkpointManager: mockCheckpointManager,
    asyncCheckpointScheduler: scheduler,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "异步快照测试", defaultCwd: gitDir, initialRoles: ["dev"] });

  // 1) Trivial Q&A skips pre-turn checkpoint completely (captureCount stays 0)
  await mgr.sendOwnerMessage(chat.id, "@研发 Node 22 的 ESM 是什么意思？");
  assert.equal(captureCount, 0);
  assert.ok(mgr.getCheckpointStats().skippedExplicit >= 1);

  // 2) Code edit schedules async checkpoint WITHOUT blocking sendTurn!
  const turnPromise = mgr.sendOwnerMessage(chat.id, "@研发 修改 src/app.mjs 修复空指针");
  await turnPromise; // Turn finishes while snapshot is STILL pending!
  assert.ok(eventsOrder.includes("sendTurn_started"));
  assert.equal(eventsOrder.includes("cp_done"), false, "sendTurn must NOT wait for slow pre-turn checkpoint");

  // 3) Calling rewindChat immediately waits for pending async checkpoint before lookup/rewind
  let rewindSettled = false;
  const rewindPromise = mgr
    .rewindChat(chat.id, { checkpointId: "cp_async_1", scope: "code" })
    .then((res) => {
      rewindSettled = true;
      return res;
    });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(rewindSettled, false, "rewindChat must wait for pending pre-turn snapshot");

  // Release snapshot -> backfills chat.checkpoints + msgEntry.checkpointId and unblocks rewindChat
  releaseSnapshot();
  const rewindRes = await rewindPromise;
  assert.equal(rewindRes.ok, true);
  assert.ok(eventsOrder.indexOf("cp_done") < eventsOrder.indexOf("rewind_cp_async_1"));
  const rawChat = mgr.getRawChat(chat.id);
  assert.ok(rawChat.checkpoints.some((c) => c.id === "cp_async_1"));
  const devMsg = rawChat.timeline.filter((e) => e.kind === "member" && e.sender?.role === "dev").at(-1);
  assert.equal(devMsg.checkpointId, "cp_async_1");
});

test("6. Fine-grained turn_stream, member_progress (with workLogPatch), message_appended, chat_meta_delta, and PerfMetricsCollector", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const events = [];
  const perfMetrics = new PerfMetricsCollector();
  let chatUpdatedCountDuringStream = 0;
  let inStreamingPhase = false;

  const sessionFactory = createFakeSessionFactory(async ({ turnOpts }) => {
    inStreamingPhase = true;
    await new Promise((r) => setTimeout(r, 20));
    turnOpts.onProgress?.({
      summary: "正在输出回复",
      textDelta: "第一段",
      thinkingDelta: "先分析",
      streamSeq: 1,
      accumulatedText: "第一段",
      workLog: [{ id: "w1", kind: "tool", verb: "Read", target: "a.mjs", state: "running" }],
      planSteps: [{ title: "分析代码", status: "in_progress" }],
    });
    await new Promise((r) => setTimeout(r, 25));
    turnOpts.onProgress?.({
      summary: "继续输出",
      textDelta: "第二段",
      streamSeq: 2,
      accumulatedText: "第一段第二段",
      workLog: [
        { id: "w1", kind: "tool", verb: "Read", target: "a.mjs", state: "done" },
        { id: "w2", kind: "tool", verb: "Edit", target: "a.mjs", state: "done" },
      ],
      planSteps: [{ title: "分析代码", status: "done" }],
    });
    inStreamingPhase = false;
    return {
      conversation_id: "conv_stream_1",
      response: "第一段第二段",
      workLog: [
        { id: "w1", kind: "tool", verb: "Read", target: "a.mjs", state: "done" },
        { id: "w2", kind: "tool", verb: "Edit", target: "a.mjs", state: "done" },
      ],
      planSteps: [{ title: "分析代码", status: "done" }],
    };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    perfMetrics,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  t.after(() => mgr.stop());

  mgr.onEvent((ev) => {
    events.push(ev);
    if (inStreamingPhase && ev.type === "chat_updated") {
      chatUpdatedCountDuringStream += 1;
    }
  });

  const chat = mgr.createChat({ title: "流式与增量事件测试", defaultCwd: tmpDir });
  await mgr.sendOwnerMessage(chat.id, "分析并回答");

  const streamEvents = events.filter((e) => e.type === "turn_stream");
  assert.equal(streamEvents.length, 2);
  assert.equal(streamEvents[0].seq, 1);
  assert.equal(streamEvents[0].reset, true, "first turn_stream frame must carry reset: true (P1-7)");
  assert.equal(streamEvents[0].textDelta, "第一段");
  assert.equal(streamEvents[0].thinkingDelta, "先分析");
  assert.equal(streamEvents[1].seq, 2);
  assert.equal(streamEvents[1].reset, false, "subsequent turn_stream frames must carry reset: false");
  assert.equal(streamEvents[1].textDelta, "第二段");

  const progressEvents = events.filter((e) => e.type === "member_progress");
  const runningProgress = progressEvents.filter((e) => e.busy === true);
  const terminalProgress = progressEvents.filter((e) => e.busy === false);
  assert.ok(runningProgress.length >= 2);
  assert.equal(runningProgress[0].lastActivity, "正在输出回复");
  assert.equal(runningProgress[0].workLogPatch.mode, "patch");
  assert.equal(runningProgress[1].lastActivity, "继续输出");
  assert.equal(runningProgress[1].workLogPatch.mode, "patch");
  assert.ok(runningProgress[1].workLogPatch.ops.some((op) => op.op === "append"));
  // Terminal busy=false member_progress must be emitted at turn completion (P1-3)
  assert.ok(terminalProgress.length >= 1, "expected terminal busy:false member_progress event");
  assert.equal(terminalProgress.at(-1).status, "idle");

  // High-frequency progress MUST NOT broadcast full-chat chat_updated
  assert.equal(chatUpdatedCountDuringStream, 0);

  // Timeline appends emit message_appended (object lastMessagePreview), chat_meta_delta (nested patch), and deltaCovered chat_updated (P0-1/P0-2/P0-3)
  const appended = events.filter((e) => e.type === "message_appended" && e.chatId === chat.id);
  const metaDeltas = events.filter((e) => e.type === "chat_meta_delta" && e.chatId === chat.id);
  const coveredUpdates = events.filter((e) => e.type === "chat_updated" && e.chat?.id === chat.id && e.deltaCovered === true);
  assert.ok(appended.length >= 2);
  assert.equal(typeof appended.at(-1).lastMessagePreview, "object");
  assert.equal(appended.at(-1).lastMessagePreview.id, appended.at(-1).message.id);
  assert.equal(typeof appended.at(-1).lastMessagePreview.author, "string");
  assert.equal(typeof appended.at(-1).lastMessagePreview.text, "string");

  assert.ok(metaDeltas.length >= 2);
  assert.ok(metaDeltas.at(-1).patch && typeof metaDeltas.at(-1).patch === "object", "chat_meta_delta must nest fields under patch");
  assert.deepEqual(metaDeltas.at(-1).patch.lastMessagePreview, appended.at(-1).lastMessagePreview);
  assert.equal(metaDeltas.at(-1).patch.title, "流式与增量事件测试");
  assert.ok(coveredUpdates.length >= 2, "_appendTimeline chat_updated must mark deltaCovered: true");

  // Telemetry captured real TTFT, totalMs, tier, and prompt token metrics
  const summary = mgr.getPerfSummary();
  assert.equal(summary.count, 1);
  assert.ok(summary.ttftAvgMs >= 15);
  assert.ok(summary.totalAvgMs >= summary.ttftAvgMs);
  assert.ok(summary.promptTokens.estimatedTotal > 0);
  assert.ok(summary.promptTokens.legacyTotal > summary.promptTokens.estimatedTotal);
});

test("7. turn-completion-guard Check B skips false-positive retry on valid cross-role dispatch/wait actions and still catches real unfinished steps", async (t) => {
  const unfinishedProgress = {
    source: "steps",
    totalSteps: 3,
    steps: [
      { title: "拆解任务", status: "done" },
      { title: "并行研发实现", status: "in_progress" },
      { title: "汇总验收", status: "pending" },
    ],
  };

  // All 5 intentional handoff/wait actions suppress false-positive incompletePlanSteps (both Stage 1 and Stage 2)
  for (const actType of ["allocate_roles", "invite_role", "handoff", "ask_user_question", "browser_watch"]) {
    const stage1 = inspectTurnCompletion({
      member: { role: "moderator" },
      cleanText: "已完成任务拆解，交由下游继续推进。",
      progress: unfinishedProgress,
      parsedActions: [{ type: actType }],
      actionResults: [],
    });
    assert.equal(stage1.ok, true, `Stage 1 ${actType} should not trigger incompletePlanSteps retry`);

    const stage2Ok = inspectTurnCompletion({
      member: { role: "moderator" },
      cleanText: "已完成任务拆解，交由下游继续推进。",
      progress: unfinishedProgress,
      parsedActions: [{ type: actType }],
      actionResults: [{ type: actType, ok: true }],
    });
    assert.equal(stage2Ok.ok, true, `Stage 2 ok ${actType} should not trigger incompletePlanSteps retry`);
  }

  // Failed dispatch action MUST still fail inspection (no false pass!)
  const stage2Failed = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "交接给研发。",
    progress: unfinishedProgress,
    parsedActions: [{ type: "handoff", target: "不存在" }],
    actionResults: [{ type: "handoff", ok: false, summary: "目标不存在" }],
  });
  assert.equal(stage2Failed.ok, false);
  assert.equal(stage2Failed.retryable, true);

  // Non-handoff action (e.g. register_resource) with unfinished steps still triggers Check B
  const nonHandoff = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "先登记一个草稿文档。",
    progress: unfinishedProgress,
    parsedActions: [{ type: "register_resource", kind: "doc", title: "草稿" }],
    actionResults: [{ type: "register_resource", ok: true }],
  });
  assert.equal(nonHandoff.ok, false);
  assert.match(nonHandoff.issues[0], /步骤清单尚未闭环/);

  // End-to-end CollabChatManager check: moderator calls update_steps (1/3 done) + allocate_roles -> 0 retries!
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let modTurns = 0;
  let devTurns = 0;
  const sessionFactory = createFakeSessionFactory(({ opts, turnOpts }) => {
    if (opts.role === "moderator") {
      modTurns += 1;
      turnOpts.onProgress?.({
        summary: "拆解并行任务",
        planSteps: unfinishedProgress.steps,
        workLog: [],
      });
      return {
        conversation_id: "conv_mod_guard",
        response:
          '已完成方案拆解并派发研发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"跨轮派发测试","notifyOnAllDone":false,"workers":[{"role":"dev","label":"研发·核心","task":"实现功能"}]}]\n```',
        planSteps: unfinishedProgress.steps,
        workLog: [],
      };
    }
    devTurns += 1;
    return { conversation_id: "conv_dev_guard", response: "功能已实现。", workLog: [] };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "跨轮派发防误触发端到端", defaultCwd: tmpDir });
  await mgr.sendOwnerMessage(chat.id, "帮我拆解并开发新模块");
  await waitFor(() => devTurns === 1);
  assert.equal(modTurns, 1, "moderator must NOT be retried when dispatching via allocate_roles with downstream pending steps");
  const mod = mgr.getChat(chat.id).members.find((m) => m.role === "moderator");
  assert.equal(mod.runtime.verification.status, "passed");
  assert.equal(mod.runtime.verification.attempts, 0);
});

test("8. Wave 4 P0-6 & P1-2 & P2-3 regressions: agy pool release/warm-reuse without _checkedOut leak, scheduler skipWhenClean honored, and noop workLogPatch omitted", async (t) => {
  const tmpDir = makeTempDir();
  const gitDir = path.join(tmpDir, "clean-repo");
  fs.mkdirSync(path.join(gitDir, ".git"), { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1) P0-6: agy session checked out from sessionPoolManager is released back to warm LRU after each turn
  let spawnSeq = 0;
  let shouldFailNext = false;
  const pooledSessions = [];
  const pool = new SessionPoolManager({
    maxWarmSessions: 4,
    maxStandbyPerProfile: 2,
    maxTotalProcesses: 6,
    sweepIntervalMs: 0,
    defaultFactory: (profile) => {
      const id = `pooled_agy_${++spawnSeq}`;
      let alive = true;
      const sess = {
        id,
        provider: profile.provider || "agy",
        ready: true,
        supportsPersistent: true,
        conversationId: profile.resumeConversationId || "",
        get alive() {
          return alive;
        },
        async sendTurn(_prompt, _timeout, { onConversationId, onProgress } = {}) {
          if (shouldFailNext) {
            shouldFailNext = false;
            throw new Error("simulated turn failure");
          }
          // Emit two identical workLog progress ticks to verify noop workLogPatch is omitted (P2-3)
          const sameLog = [{ id: "t1", kind: "tool", verb: "Read", target: "x.mjs", state: "done" }];
          onProgress?.({ summary: "步1", workLog: sameLog, planSteps: [{ title: "步骤1", status: "in_progress" }] });
          onProgress?.({ summary: "步1继续", workLog: sameLog, planSteps: [{ title: "步骤1", status: "done" }] });
          const convId = sess.conversationId || `conv_${id}`;
          sess.conversationId = convId;
          onConversationId?.(convId);
          return {
            conversation_id: convId,
            response: "池复用轮次完成",
            workLog: sameLog,
            planSteps: [{ title: "步骤1", status: "done" }],
          };
        },
        async abortTurn() {
          alive = false;
        },
        close() {
          alive = false;
        },
        async closeAndWait() {
          alive = false;
        },
      };
      pooledSessions.push(sess);
      return sess;
    },
  });
  t.after(() => pool.shutdown());

  // 2) P1-2: AsyncCheckpointScheduler with skipWhenClean: true is NOT overridden by CollabChatManager
  let captureInvocations = 0;
  const mockCpMgr = {
    async captureSnapshot() {
      captureInvocations += 1;
      return { id: "cp_should_not_run", isGitRepo: true };
    },
    pruneChat() {},
  };
  const cleanScheduler = new AsyncCheckpointScheduler({
    skipWhenClean: true,
    gitStatusRunner: async () => ({ isGitRepo: true, dirty: false }),
  });
  t.after(() => cleanScheduler.dispose());

  // Note: Do NOT pass custom sessionFactory so CollabChatManager exercises real SessionPoolManager acquire/release path!
  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionPoolManager: pool,
    checkpointManager: mockCpMgr,
    asyncCheckpointScheduler: cleanScheduler,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
  });
  t.after(() => mgr.stop());

  const emitted = [];
  mgr.onEvent((ev) => emitted.push(ev));

  const chat = mgr.createChat({ title: "池归还与干净仓跳过测试", defaultCwd: gitDir, initialRoles: ["dev"] });

  // Turn 1 (dev write task on clean repo): acquires session (standby or cold) -> releases to warm LRU (checkedOutCount=0)
  await mgr.sendOwnerMessage(chat.id, "@研发 修改 src/foo.mjs 补逻辑");
  await cleanScheduler.waitPending(chat.id);
  assert.equal(captureInvocations, 0, "clean repo must skip captureSnapshot when scheduler.skipWhenClean=true (P1-2)");
  assert.ok(cleanScheduler.getStats().skippedClean >= 1);

  const statsAfterT1 = pool.getStats();
  assert.equal(statsAfterT1.checkedOutCount, 0, "agy session must be released back to pool after turn 1 (P0-6)");
  assert.equal(statsAfterT1.warmCount, 1, "healthy session with conversationId must enter warm LRU pool");

  // P2-3: second progress event with unchanged workLog must omit workLogPatch
  const devProgressEvents = emitted.filter((e) => e.type === "member_progress" && e.busy === true);
  assert.ok(devProgressEvents.length >= 2);
  assert.equal("workLogPatch" in devProgressEvents[1], false, "noop workLogPatch must be omitted (P2-3)");

  // Turn 2: re-acquires same conversationId from warm LRU (O(1) warm hit!) and releases cleanly again
  await mgr.sendOwnerMessage(chat.id, "@研发 再补一条日志");
  const statsAfterT2 = pool.getStats();
  assert.equal(statsAfterT2.warmHits, 1, "turn 2 must hit warm LRU pool for resumed agy session");
  assert.equal(statsAfterT2.checkedOutCount, 0, "checkedOutCount must return to 0 after turn 2");
  assert.equal(statsAfterT2.warmCount, 1);

  // Turn 3 (dev error): dev's failed session is released as non-reusable (closed & absent from warmPool),
  // never leaks _checkedOut, and emits terminal busy:false status:error member_progress.
  const devMember = mgr.getChat(chat.id).members.find((m) => m.role === "dev");
  const devConvId = devMember.conversationId;
  const devSession = pooledSessions.find((s) => s.conversationId === devConvId);
  assert.ok(devSession && devSession.alive, "dev session should be alive in warm pool before turn 3");

  shouldFailNext = true;
  await mgr.sendOwnerMessage(chat.id, "@研发 触发异常测试");
  // Wait briefly for any auto-escalation turn on moderator to settle
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(devSession.alive, false, "errored dev session must be closed on non-reusable release");
  assert.equal(
    pool.dropWarmSession(devConvId, { provider: "agy" }),
    0,
    "errored dev session must not re-enter warm LRU pool",
  );
  const errTerminal = emitted.filter(
    (e) => e.type === "member_progress" && e.memberId === devMember.id && e.busy === false && e.status === "error",
  );
  assert.ok(errTerminal.length >= 1, "failed turn must emit terminal busy:false status:error member_progress");
  assert.equal(pool.getStats().checkedOutCount, 0, "failed turn must never leak _checkedOut");

  // Turn 4 (moderator error, no escalation): pool warmCount drops cleanly to 0 with 0 checkedOut
  shouldFailNext = true;
  await mgr.sendOwnerMessage(chat.id, "@主管理 触发主管理异常测试");
  const statsAfterModErr = pool.getStats();
  assert.equal(statsAfterModErr.checkedOutCount, 0, "moderator failed turn must never leak _checkedOut");
  assert.equal(statsAfterModErr.warmCount, 0, "all errored sessions must be evicted as non-reusable");
});

test("9. extractGroupActionsFromText ignores inline backtick references in prose, parses valid line-start fences, and avoids false completion-guard retries", async (t) => {
  // 1) Pure prose with inline ```group-actions / ```master-actions mentions must NOT trigger fence parsing or errors
  const inlineOnly = [
    "已排查完成：回复正文里提到 ```group-actions JSON 数组或 ` ```group-actions ` 与 ```master-actions 标记时，不应被当作代码块起点。",
    "- 列表里提及 ```group-actions 也不应误触发",
    "```group-actions 后面带正文说明同样不是合法围栏开头",
    "    ```group-actions",
    '    [{"type":"handoff","target":"不应解析"}]',
    "    ```",
  ].join("\n");
  const inlineRes = extractGroupActionsFromText(inlineOnly);
  assert.equal(inlineRes.hadActionFence, false);
  assert.equal(inlineRes.actions.length, 0);
  assert.equal(inlineRes.parseErrors.length, 0);
  assert.equal(inlineRes.cleanText, inlineOnly);

  // 2) Mixed prose: inline mentions before & after real line-start fenced blocks (with 0-3 leading spaces/tab, CRLF, and consecutive blocks)
  const mixed = [
    "先说明协议：普通讨论无需附 ```group-actions 块。",
    "   ```group-actions   ",
    '[{"type":"handoff","target":"研发·A","message":"处理A"}]',
    "   ```  ",
    "\t```master-actions",
    '[{"type":"register_resource","kind":"doc","title":"结果文档"}]',
    "\t```",
    "附注：上文合法块已解析，行内提及 ```group-actions 仍原样保留。",
  ].join("\r\n");
  const mixedRes = extractGroupActionsFromText(mixed);
  assert.equal(mixedRes.hadActionFence, true);
  assert.equal(mixedRes.parseErrors.length, 0);
  assert.equal(mixedRes.actions.length, 2);
  assert.equal(mixedRes.actions[0].type, "handoff");
  assert.equal(mixedRes.actions[0].target, "研发·A");
  assert.equal(mixedRes.actions[1].type, "register_resource");
  assert.match(mixedRes.cleanText, /普通讨论无需附 ```group-actions 块。/);
  assert.match(mixedRes.cleanText, /行内提及 ```group-actions 仍原样保留。/);

  // 3) Broken JSON closed by a line-start closing fence must NOT swallow subsequent prose containing inline triple backticks
  const brokenWithTrailingInline = [
    "准备派发。",
    "```group-actions",
    '[{"type":"handoff", BROKEN}]',
    "```",
    "后续说明中提到 ` ``` ` 符号应保留。",
  ].join("\n");
  const brokenRes = extractGroupActionsFromText(brokenWithTrailingInline);
  assert.equal(brokenRes.hadActionFence, true);
  assert.equal(brokenRes.actions.length, 0);
  assert.equal(brokenRes.parseErrors.length, 1);
  assert.match(brokenRes.parseErrors[0], /解析失败/);
  assert.match(brokenRes.cleanText, /后续说明中提到 ` ``` ` 符号应保留。/);

  // 4) End-to-end CollabChatManager: prose mentioning ```group-actions inline causes ZERO completion-guard retries
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let modTurns = 0;
  const sessionFactory = createFakeSessionFactory(() => {
    modTurns += 1;
    return {
      conversation_id: "conv_inline_ref",
      response:
        "排查结论：该问题是由于正文行内提及 ```group-actions 标记被旧正则误匹配导致，现已修复。",
      workLog: [],
    };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 2 },
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "行内反引号防误触发", defaultCwd: tmpDir });
  await mgr.sendOwnerMessage(chat.id, "解释一下这个解析缺陷");
  assert.equal(modTurns, 1, "inline ```group-actions mention in prose must NOT trigger completion-guard retry");
  const mod = mgr.getChat(chat.id).members.find((m) => m.role === "moderator");
  assert.equal(mod.runtime.verification.status, "passed");
  assert.equal(mod.runtime.verification.attempts, 0);
});

test("10. Persisted member.injectedCapabilityPacks prevents L1 re-injection across self-check retries and restart/--resume, and clears on /compact", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const promptsMgr1 = [];
  let retryAttempt = 0;
  const factory1 = createFakeSessionFactory(({ prompt }) => {
    promptsMgr1.push(prompt);
    // Simulate a self-check retry on Turn 2 when automation pack is injected for the first time
    if (prompt.includes("触发自检续跑")) {
      retryAttempt += 1;
      if (retryAttempt === 1) {
        return {
          conversation_id: "conv_persist_l1",
          response: "我先准备一下。\n```group-actions\n[{BROKEN}]\n```",
          workLog: [],
        };
      }
      return {
        conversation_id: "conv_persist_l1",
        response: "已说明定时任务方案，暂未创建。",
        workLog: [],
      };
    }
    return { conversation_id: "conv_persist_l1", response: "处理完成。", workLog: [] };
  });

  const mgr1 = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory: factory1,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 1 },
  });

  const chat = mgr1.createChat({ title: "L1能力包持久化防重", defaultCwd: tmpDir });
  const modId = chat.members.find((m) => m.role === "moderator").id;

  // Turn 1: triggers memory_tools + browser + preview
  await mgr1.sendOwnerMessage(chat.id, "先查一下长期记忆，再打开浏览器截屏检查页面");
  assert.equal(promptsMgr1.length, 1);
  assert.match(promptsMgr1[0], /WORKBENCH_BROWSER_CTL/);
  assert.match(promptsMgr1[0], /search_memory/);

  const rawAfterT1 = mgr1.getRawChat(chat.id).members.find((m) => m.id === modId);
  assert.ok(Array.isArray(rawAfterT1.injectedCapabilityPacks));
  assert.ok(rawAfterT1.injectedCapabilityPacks.includes("browser"));
  assert.ok(rawAfterT1.injectedCapabilityPacks.includes("memory_tools"));
  assert.ok(rawAfterT1.injectedCapabilityPacks.includes("preview"));

  // Turn 2: triggers automation + self-check retry -> automation must be injected on attempt 1 ONLY, NEVER on retry attempt 2
  await mgr1.sendOwnerMessage(chat.id, "触发自检续跑：讨论一下每天早上9点的定时任务设计");
  assert.equal(retryAttempt, 2, "Turn 2 should execute 1 initial attempt + 1 self-check retry");
  assert.equal(promptsMgr1.length, 3);
  assert.match(promptsMgr1[1], /create_automation/, "attempt 1 should inject automation L1 pack");
  assert.equal(promptsMgr1[2].includes("create_automation"), false, "self-check retry must NOT re-inject automation pack");
  assert.equal(promptsMgr1[2].includes("WORKBENCH_BROWSER_CTL"), false, "self-check retry must NOT re-inject browser pack");
  assert.equal(promptsMgr1[2].includes("search_memory"), false, "self-check retry must NOT re-inject memory_tools pack");

  await mgr1.stop();

  // Simulate full app restart: brand new CollabChatManager loading the same chat from disk
  const promptsMgr2 = [];
  const resumeIdsMgr2 = [];
  const factory2 = createFakeSessionFactory(({ prompt, opts }) => {
    promptsMgr2.push(prompt);
    resumeIdsMgr2.push(opts.resumeConversationId || "");
    if (prompt.includes("执行上下文压缩")) {
      return { conversation_id: opts.resumeConversationId || "conv_compact", response: "压缩摘要：已保留核心上下文。", workLog: [] };
    }
    return { conversation_id: opts.resumeConversationId || "conv_after_compact", response: "已继续完成。", workLog: [] };
  });

  const mgr2 = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory: factory2,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 1 },
  });
  t.after(() => mgr2.stop());

  const reloadedMod = mgr2.getRawChat(chat.id).members.find((m) => m.id === modId);
  assert.equal(reloadedMod.conversationId, "conv_persist_l1");
  assert.ok(reloadedMod.injectedCapabilityPacks.includes("browser"));
  assert.ok(reloadedMod.injectedCapabilityPacks.includes("memory_tools"));
  assert.ok(reloadedMod.injectedCapabilityPacks.includes("automation"));

  // Turn 3 after restart (--resume): mentioning browser + memory + automation MUST NOT re-inject any of them
  await mgr2.sendOwnerMessage(chat.id, "重启后继续：再查一下长期记忆、截屏确认，并复核每天9点的定时任务");
  assert.equal(promptsMgr2.length, 1);
  assert.equal(resumeIdsMgr2[0], "conv_persist_l1", "restart turn must --resume persisted conversationId");
  assert.equal(promptsMgr2[0].includes("按需补注能力协议"), false, "resumed session must NOT re-inject already persisted L1 packs");
  assert.equal(promptsMgr2[0].includes("WORKBENCH_BROWSER_CTL"), false);
  assert.equal(promptsMgr2[0].includes("search_memory"), false);
  assert.equal(promptsMgr2[0].includes("create_automation"), false);

  // Turn 4 after restart (--resume): triggering a NEW untracked L1 pack (mr_review) still injects once, then dedups
  await mgr2.sendOwnerMessage(chat.id, "顺便评审一下 PR https://github.com/org/repo/pull/88");
  assert.equal(promptsMgr2.length, 2);
  assert.match(promptsMgr2[1], /按需补注能力协议/);
  assert.match(promptsMgr2[1], /mr_review|mr_control/);
  assert.equal(promptsMgr2[1].includes("WORKBENCH_BROWSER_CTL"), false);
  assert.equal(promptsMgr2[1].includes("search_memory"), false);

  await mgr2.sendOwnerMessage(chat.id, "再看一眼这个 PR 的评审意见");
  assert.equal(promptsMgr2.length, 3);
  assert.equal(promptsMgr2[2].includes("按需补注能力协议"), false, "newly added mr_review must not repeat on follow-up");

  // /compact clears conversationId AND member.injectedCapabilityPacks -> next turn cleanly re-injects needed L1 packs
  const compactRes = await mgr2.compactMemberContext(chat.id, { memberId: modId });
  assert.equal(compactRes.ok, true);
  const modAfterCompact = mgr2.getRawChat(chat.id).members.find((m) => m.id === modId);
  assert.equal(modAfterCompact.conversationId, "");
  assert.deepEqual(modAfterCompact.injectedCapabilityPacks, []);
  assert.equal(mgr2._injectedCapabilityPacks.has(mgr2._runtimeKey(chat.id, modId)), false);

  const countBeforePostCompact = promptsMgr2.length;
  await mgr2.sendOwnerMessage(chat.id, "压缩后再次打开浏览器截屏并查一下长期记忆");
  const postCompactPrompt = promptsMgr2[countBeforePostCompact];
  assert.match(postCompactPrompt, /WORKBENCH_BROWSER_CTL/, "post-compact fresh session must re-allow browser L1 pack injection");
  assert.match(postCompactPrompt, /search_memory/, "post-compact fresh session must re-allow memory_tools L1 pack injection");
  assert.ok(modAfterCompact.injectedCapabilityPacks.includes("browser"));
  assert.ok(modAfterCompact.injectedCapabilityPacks.includes("memory_tools"));
});

test("12. Compact compatibility replacements and legacy protocolBlock enforce AI-autonomy and extreme ask_user_question restraint", () => {
  const chat = {
    id: "chat_autonomy_wiring",
    title: "自主推进策略接线测试",
    defaultCwd: "/workspace/demo",
    previewDomain: "autonomy.localhost",
  };
  const mod = { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理" };
  const dev = { id: "m_dev", role: "dev", label: "研发·核心", roleTag: "研发" };

  const compactMod = buildRoleSystemPrompt(chat, mod, { triggerPrompt: "实现一个新功能", compactMode: true });
  assert.match(compactMod, /2\. 工作量评估与动态多角色分工：轻量用1研发/);
  assert.match(compactMod, /完工自检纪律：/);
  assert.match(compactMod, /AI全执行/);
  assert.match(compactMod, /禁步步反问/);

  const legacyDev = buildRoleSystemPrompt(chat, dev, { config: { legacyFullPrompt: true } });
  assert.match(legacyDev, /AI 全执行与自主推进策略/);
  assert.match(legacyDev, /极度克制/);
  assert.match(legacyDev, /不可逆高危外部操作、显式硬门禁确认、或确实缺失外部凭据\/人工交互/);
  assert.match(legacyDev, /严禁做一步问一步或频繁弹窗打扰/);
  assert.match(legacyDev, /执行中途严禁借按钮停顿/);
});

test("13. turn_stream emits strictly contiguous seq even when tool/empty progress callbacks advance p.streamSeq", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let capturedLiveStreamSeqDuringTurn = 0;
  let capturedResetSeqDuringTurn = 0;
  let modRef = null;
  let mgrRef = null;
  let chatId = "";

  const sessionFactory = createFakeSessionFactory(async ({ turnOpts }) => {
    const rt = mgrRef._getRuntime(chatId, modRef.id);
    // Tool call before any text advances p.streamSeq to 1 with empty text/thinking deltas
    turnOpts.onProgress?.({
      summary: "执行 read_file",
      streamSeq: 1,
      workLog: [{ id: "w1", kind: "tool", verb: "Read", target: "a.mjs", state: "done" }],
    });
    // First text chunk arrives with jumped p.streamSeq = 2
    turnOpts.onProgress?.({
      summary: "正在输出第一段",
      textDelta: "第一段",
      streamSeq: 2,
      accumulatedText: "第一段",
      workLog: [{ id: "w1", kind: "tool", verb: "Read", target: "a.mjs", state: "done" }],
    });
    // Intermediate tool/empty progress callback advances p.streamSeq to 3 without text/thinking
    turnOpts.onProgress?.({
      summary: "执行 edit_file",
      streamSeq: 3,
      workLog: [
        { id: "w1", kind: "tool", verb: "Read", target: "a.mjs", state: "done" },
        { id: "w2", kind: "tool", verb: "Edit", target: "a.mjs", state: "done" },
      ],
    });
    // Second text chunk arrives with jumped p.streamSeq = 4
    turnOpts.onProgress?.({
      summary: "正在输出第二段",
      textDelta: "第二段",
      streamSeq: 4,
      accumulatedText: "第一段第二段",
      workLog: [
        { id: "w1", kind: "tool", verb: "Read", target: "a.mjs", state: "done" },
        { id: "w2", kind: "tool", verb: "Edit", target: "a.mjs", state: "done" },
      ],
    });
    capturedLiveStreamSeqDuringTurn = rt.liveStreamSeq;

    // Explicit p.reset restarts transport seq back to 1
    turnOpts.onProgress?.({
      summary: "重置后重新输出",
      textDelta: "新段",
      streamSeq: 99,
      accumulatedText: "新段",
      reset: true,
    });
    capturedResetSeqDuringTurn = rt.liveStreamSeq;

    return {
      conversation_id: "conv_contiguous_seq",
      response: "新段",
      workLog: [],
    };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  mgrRef = mgr;
  t.after(() => mgr.stop());

  const events = [];
  mgr.onEvent((ev) => events.push(ev));

  const chat = mgr.createChat({ title: "turn_stream连续序号回归", defaultCwd: tmpDir });
  chatId = chat.id;
  modRef = chat.members.find((m) => m.role === "moderator");

  await mgr.sendOwnerMessage(chat.id, "运行回归");

  const streamEvents = events.filter((e) => e.type === "turn_stream" && e.chatId === chat.id);
  assert.equal(streamEvents.length, 3);
  assert.equal(streamEvents[0].seq, 1);
  assert.equal(streamEvents[0].reset, true);
  assert.equal(streamEvents[0].textDelta, "第一段");

  assert.equal(streamEvents[1].seq, 2);
  assert.equal(streamEvents[1].reset, false);
  assert.equal(streamEvents[1].textDelta, "第二段");
  assert.equal(capturedLiveStreamSeqDuringTurn, 2);

  assert.equal(streamEvents[2].seq, 1);
  assert.equal(streamEvents[2].reset, true);
  assert.equal(streamEvents[2].textDelta, "新段");
  assert.equal(capturedResetSeqDuringTurn, 1);
  assert.ok(streamEvents.every((e) => typeof e.startedAt === "number" && e.startedAt > 0));
});

test("14. handleTurnProgress carries startedAt, clears state on empty reset, and derives delta from accumulatedText prefix", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let capturedStartedAt = 0;
  let stateAfterEmptyReset = null;
  let modRef = null;
  let mgrRef = null;
  let chatId = "";

  const sessionFactory = createFakeSessionFactory(async ({ turnOpts }) => {
    const rt = mgrRef._getRuntime(chatId, modRef.id);
    capturedStartedAt = rt.startedAt;

    // 1) Initial text + thinking chunk
    turnOpts.onProgress?.({
      summary: "首段",
      textDelta: "Hello",
      thinkingDelta: "plan",
      accumulatedText: "Hello",
    });
    // 2) Pure accumulatedText strictly extending prior prefix (empty textDelta) -> derives " world"
    turnOpts.onProgress?.({
      summary: "补前缀",
      textDelta: "",
      accumulatedText: "Hello world",
    });
    // 3) Same-length accumulatedText and non-prefix accumulatedText -> must NOT emit turn_stream
    turnOpts.onProgress?.({
      summary: "同长跳过",
      textDelta: "",
      accumulatedText: "Hello world",
    });
    turnOpts.onProgress?.({
      summary: "非前缀跳过",
      textDelta: "",
      accumulatedText: "CompletelyDifferent",
    });
    // 4) Empty reset clears liveStreamingText, liveThinkingText, and liveStreamSeq without emitting
    turnOpts.onProgress?.({
      summary: "空重置",
      textDelta: "",
      thinkingDelta: "",
      reset: true,
    });
    stateAfterEmptyReset = {
      text: rt.liveStreamingText,
      thinking: rt.liveThinkingText,
      seq: rt.liveStreamSeq,
    };
    // 5) Reset with pure accumulatedText derives full prefix and restarts seq at 1
    turnOpts.onProgress?.({
      summary: "带累计文本重置",
      textDelta: "",
      thinkingDelta: "",
      accumulatedText: "重开前缀",
      reset: true,
    });
    return { conversation_id: "conv_reset_edge", response: "重开前缀", workLog: [] };
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
    config: { zombieSweepIntervalMs: 0 },
  });
  mgrRef = mgr;
  t.after(() => mgr.stop());

  const events = [];
  mgr.onEvent((ev) => events.push(ev));

  const chat = mgr.createChat({ title: "reset与accumulatedText边界回归", defaultCwd: tmpDir });
  chatId = chat.id;
  modRef = chat.members.find((m) => m.role === "moderator");

  await mgr.sendOwnerMessage(chat.id, "验证边界");

  assert.deepEqual(stateAfterEmptyReset, { text: "", thinking: "", seq: 0 });
  const streamEvents = events.filter((e) => e.type === "turn_stream" && e.chatId === chat.id);
  assert.equal(streamEvents.length, 3);

  assert.equal(streamEvents[0].seq, 1);
  assert.equal(streamEvents[0].reset, true);
  assert.equal(streamEvents[0].textDelta, "Hello");
  assert.equal(streamEvents[0].startedAt, capturedStartedAt);

  assert.equal(streamEvents[1].seq, 2);
  assert.equal(streamEvents[1].reset, false);
  assert.equal(streamEvents[1].textDelta, " world");
  assert.equal(streamEvents[1].startedAt, capturedStartedAt);

  assert.equal(streamEvents[2].seq, 1);
  assert.equal(streamEvents[2].reset, true);
  assert.equal(streamEvents[2].textDelta, "重开前缀");
  assert.equal(streamEvents[2].startedAt, capturedStartedAt);
});
