import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import {
  AutoReflowState,
  buildAutoReflowSummaryPrompt,
  buildWaitBarrierAbortFallbackPrompt,
  isWaitOrModeratorHandoffAction,
} from "../src/collab/auto-reflow-state.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("AutoReflowState pure state machine covers barriers, relay, TOCTOU, and cleanup", () => {
  const st = new AutoReflowState();
  const chatId = "chat_unit";

  // Idle group without barrier ignores non-auto worker completion
  assert.deepEqual(
    st.evaluateWorkerCompletion({
      chatId,
      isAutoHandoff: false,
      isMrMerged: false,
      hasDeferredReflowAction: false,
      selfQueueLen: 0,
      hasOtherActiveWorkers: false,
      hasRunningBatches: false,
    }),
    { action: "ignore", clearBarrier: false },
  );

  // Moderator yields while worker active -> arms moderator_yield barrier
  st.beginModeratorTurn(chatId, { turnSeq: 1, startedAt: 100, hadActiveWorkersAtStart: true });
  const d1 = st.evaluateModeratorTurnEnd({
    chatId,
    turnSeq: 1,
    ok: true,
    handedOffToWorker: false,
    hasDeferredReflowAction: false,
    modQueueLen: 0,
    hasActiveWorkers: true,
    hasRunningBatches: false,
  });
  assert.equal(d1.action, "arm_barrier");
  assert.equal(d1.reason, "moderator_yield");
  st.armWaitBarrier(chatId, { reason: d1.reason, armedAt: 150, lastModIdx: 2, lastModTs: 120 });

  // Non-auto worker finishes with another worker busy -> keeps moderator_yield barrier
  assert.deepEqual(
    st.evaluateWorkerCompletion({
      chatId,
      isAutoHandoff: false,
      hasOtherActiveWorkers: true,
    }),
    { action: "defer_relay", reason: "moderator_yield" },
  );

  // Auto-handoff worker finishes with queue non-empty -> arms auto_reflow_relay
  assert.deepEqual(
    st.evaluateWorkerCompletion({
      chatId,
      isAutoHandoff: true,
      selfQueueLen: 1,
    }),
    { action: "defer_relay", reason: "auto_reflow_relay" },
  );

  // Explicit ask_user_question suppresses reflow and requests barrier clear
  assert.deepEqual(
    st.evaluateWorkerCompletion({
      chatId,
      isAutoHandoff: false,
      hasDeferredReflowAction: true,
      explicitWaitOrModHandoff: isWaitOrModeratorHandoffAction([{ type: "ask_user_question", ok: true }]),
    }),
    { action: "suppress", clearBarrier: true },
  );

  // Final eligible worker with all clear triggers reflow
  assert.deepEqual(
    st.evaluateWorkerCompletion({
      chatId,
      isAutoHandoff: false,
      selfQueueLen: 0,
      hasOtherActiveWorkers: false,
      hasRunningBatches: false,
    }),
    { action: "reflow" },
  );

  // Reverse TOCTOU: worker completes while moderator turn is active
  st.beginModeratorTurn(chatId, { turnSeq: 2, startedAt: 200, hadActiveWorkersAtStart: true });
  assert.equal(st.hasWaitBarrier(chatId), false, "new moderator turn clears stale wait barrier");
  assert.deepEqual(
    st.evaluateWorkerCompletion({
      chatId,
      isAutoHandoff: false,
    }),
    { action: "ignore_and_record", clearBarrier: false },
  );
  st.recordWorkerCompletionDuringModeratorTurn(chatId, { memberId: "m_ui", memberLabel: "dev-ui", completedAt: 210 });
  const d2 = st.evaluateModeratorTurnEnd({
    chatId,
    turnSeq: 2,
    ok: true,
    hasActiveWorkers: false,
    hasRunningBatches: false,
  });
  assert.equal(d2.action, "reflow_unobserved");
  assert.equal(d2.unobservedCompletions[0].memberLabel, "dev-ui");
  assert.equal(st.hasActiveModeratorTurn(chatId), false);

  // Ordinary moderator turn starting idle does NOT arm barrier or reflow for concurrent non-auto worker
  st.beginModeratorTurn(chatId, { turnSeq: 3, startedAt: 300, hadActiveWorkersAtStart: false, isAutoHandoffTurn: false });
  assert.equal(
    st.evaluateModeratorTurnEnd({
      chatId,
      turnSeq: 3,
      ok: true,
      hasActiveWorkers: true,
      hasRunningBatches: false,
    }).action,
    "none",
  );
  st.beginModeratorTurn(chatId, { turnSeq: 4, startedAt: 400, hadActiveWorkersAtStart: false, isAutoHandoffTurn: false });
  st.recordWorkerCompletionDuringModeratorTurn(chatId, { memberId: "m_ui", memberLabel: "dev-ui", completedAt: 410, isAutoHandoff: false });
  assert.equal(
    st.evaluateModeratorTurnEnd({
      chatId,
      turnSeq: 4,
      ok: true,
      hasActiveWorkers: false,
      hasRunningBatches: false,
    }).action,
    "none",
  );

  // Prompt helpers preserve excludeMsgId and abort guidance
  const { reflowPrompt } = buildAutoReflowSummaryPrompt({
    chat: {
      members: [{ id: "mod", role: "moderator", engine: "agy" }, { id: "u", role: "dev", engine: "agy", label: "dev-ui" }],
      timeline: [
        { id: "m1", kind: "member", ts: 10, sender: { memberId: "mod", role: "moderator", label: "主管理" }, text: "派发" },
        { id: "w1", kind: "member", ts: 20, sender: { memberId: "u", role: "dev", label: "dev-ui" }, text: "UI 完工摘要" },
        { id: "m2", kind: "member", ts: 30, sender: { memberId: "mod", role: "moderator", label: "主管理" }, text: "让行等待" },
      ],
    },
    member: { id: "u", label: "dev-ui" },
    mod: { id: "mod" },
    excludeMsgId: "m2",
  });
  assert.match(reflowPrompt, /UI 完工摘要/);
  assert.doesNotMatch(reflowPrompt, /让行等待/);
  assert.match(
    buildWaitBarrierAbortFallbackPrompt({ memberLabel: "dev-ui", statusWord: "已中止", reason: "手动取消" }),
    /人工主动叫停\/中止\/移出则勿擅自重启/,
  );
});

test("Lost Wakeup full timeline: batch 3/3 + external sync(isAutoHandoff:false) -> mod yields -> @dev-ui finishes -> mod wakes once", async () => {
  const dir = makeTempDir("wb-lost-wakeup-");
  const modPrompts = [];
  let modCalls = 0;
  let uiStarted = false;
  let coreBatchStarted = false;
  const releaseCoreBatch = makeDeferred();
  const releaseUi = makeDeferred();

  const sessionFactory = ({ role, memberId, memberLabel }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      const ownCmd = prompt.split("=== 来自").pop() || prompt;
      const name = memberLabel || role;
      if (role === "moderator") {
        modCalls += 1;
        modPrompts.push(ownCmd);
        if (ownCmd.includes("[START_BATCH_3]")) {
          return {
            conversation_id: `conv-${memberId}`,
            response:
              '启动三路并行。\n```group-actions\n' +
              JSON.stringify([
                {
                  type: "allocate_roles",
                  planTitle: "三路并行修复",
                  workers: [
                    { label: "dev-core", role: "dev", task: "BATCH_CORE" },
                    { label: "dev-art", role: "dev", task: "BATCH_ART" },
                    { label: "dev-ui", role: "dev", task: "BATCH_UI" },
                  ],
                },
              ]) +
              "\n```",
            workLog: [],
          };
        }
        if (ownCmd.includes("三路并行修复")) {
          return {
            conversation_id: `conv-${memberId}`,
            response: "批次已汇总，发现 @dev-ui 仍在执行跨对话进度同步，本轮先让行等待 @dev-ui 完工。",
            workLog: [],
          };
        }
        return { conversation_id: `conv-${memberId}`, response: "已收到 @dev-ui 同步完工并完成收口。", workLog: [] };
      }

      if (ownCmd.includes("BATCH_CORE")) {
        coreBatchStarted = true;
        await releaseCoreBatch.promise;
        return { conversation_id: `conv-${memberId}`, response: `${name} 批次任务完工。`, workLog: [] };
      }
      if (ownCmd.includes("跨对话进度同步")) {
        uiStarted = true;
        await releaseUi.promise;
        return { conversation_id: `conv-${memberId}`, response: "dev-ui 同步任务全部完工。", workLog: [] };
      }
      return { conversation_id: `conv-${memberId}`, response: `${name} 批次任务完工。`, workLog: [] };
    },
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "LostWakeup复现", defaultCwd: dir, initialRoles: [] });
    await mgr.sendOwnerMessage(chat.id, "[START_BATCH_3]");
    await waitFor(() => coreBatchStarted && mgr.getChat(chat.id).members.some((m) => m.label === "dev-ui"));
    const devUi = mgr.getChat(chat.id).members.find((m) => m.label === "dev-ui");

    // Queue external cross-chat sync with isAutoHandoff: false while batch 3/3 is still running
    void mgr._enqueueMemberTurn(chat.id, devUi.id, {
      triggerPrompt: "[跨对话进度同步 | src=chat_other] 请补核 UI 状态",
      fromLabel: "跨对话进度同步",
      isAutoHandoff: false,
    });
    await waitFor(() => uiStarted);

    // Finish batch 3/3 -> wakes moderator (modCalls === 2) -> moderator yields while @dev-ui is still blocked
    releaseCoreBatch.resolve();
    await waitFor(() => modCalls === 2 && uiStarted && mgr._autoReflowState.hasWaitBarrier(chat.id));
    assert.equal(mgr._autoReflowState.getWaitBarrier(chat.id).reason, "moderator_yield");

    // Release @dev-ui -> must wake moderator automatically once
    releaseUi.resolve();
    await waitFor(() => modCalls === 3);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(modCalls, 3, "must wake moderator exactly once after @dev-ui finishes");
    assert.match(modPrompts[2], /子角色完工自动回流/);
    assert.match(modPrompts[2], /dev-ui 同步任务全部完工/);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(chat.id), false);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Reverse TOCTOU: worker(isAutoHandoff:false) completes during moderator turn -> immediate single catch-up reflow", async () => {
  const dir = makeTempDir("wb-toctou-wakeup-");
  const modPrompts = [];
  let modCalls = 0;
  let modHoldStarted = false;
  let devStarted = false;
  const releaseDev = makeDeferred();
  const releaseMod = makeDeferred();
  let devFinished = false;

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      const ownCmd = prompt.split("=== 来自").pop() || prompt;
      if (role === "moderator") {
        modCalls += 1;
        modPrompts.push(ownCmd);
        if (ownCmd.includes("[MOD_THINKING]")) {
          modHoldStarted = true;
          await releaseMod.promise;
          return { conversation_id: `conv-${memberId}`, response: "基于旧快照先等 @dev-ui 完成。", workLog: [] };
        }
        return { conversation_id: `conv-${memberId}`, response: "收到补发回流，正式收口。", workLog: [] };
      }
      if (ownCmd.includes("[FAST_SYNC]")) {
        devStarted = true;
        await releaseDev.promise;
        devFinished = true;
        return { conversation_id: `conv-${memberId}`, response: "SYNC_DONE_DURING_MOD_TURN", workLog: [] };
      }
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    },
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "TOCTOU复现", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const devUi = mgr.getChat(chat.id).members.find((m) => m.label === "dev-ui");

    // Start @dev-ui BEFORE moderator starts so hadActiveWorkersAtStart === true
    const devTurn = mgr._enqueueMemberTurn(chat.id, devUi.id, {
      triggerPrompt: "[FAST_SYNC]",
      fromLabel: "跨对话进度同步",
      isAutoHandoff: false,
    });
    await waitFor(() => devStarted);

    const modTurn = mgr.sendOwnerMessage(chat.id, "[MOD_THINKING]");
    await waitFor(() => modHoldStarted);
    assert.equal(mgr._autoReflowState.getModeratorTurnSnapshot(chat.id)?.hadActiveWorkersAtStart, true);

    // Worker completes (isAutoHandoff: false) while moderator is still thinking
    releaseDev.resolve();
    await devTurn;
    await waitFor(() => devFinished && !mgr.isMemberBusy(chat.id, devUi.id));

    releaseMod.resolve();
    await modTurn;

    await waitFor(() => modCalls === 2);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(modCalls, 2, "must fire exactly one TOCTOU catch-up reflow and never loop");
    assert.match(modPrompts[1], /子角色完工自动回流/);
    assert.match(modPrompts[1], /SYNC_DONE_DURING_MOD_TURN/);
    assert.doesNotMatch(modPrompts[1], /基于旧快照先等/);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Relay baton passes from isAutoHandoff:true to tail isAutoHandoff:false across both another worker and same-member queue", async () => {
  const dir = makeTempDir("wb-relay-baton-");
  const modPrompts = [];
  let modCalls = 0;
  let coreStarted = false;
  let uiStarted = false;
  const releaseCore = makeDeferred();
  const releaseUi = makeDeferred();
  let sameMemberFirstStarted = false;
  const releaseSameFirst = makeDeferred();

  const sessionFactory = ({ role, memberId, memberLabel }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      const ownCmd = prompt.split("=== 来自").pop() || prompt;
      const name = memberLabel || role;
      if (role === "moderator") {
        modCalls += 1;
        modPrompts.push(ownCmd);
        return { conversation_id: `conv-${memberId}`, response: "主管理已收到接力回流。", workLog: [] };
      }
      if (ownCmd.includes("[CORE_AUTO]")) {
        coreStarted = true;
        await releaseCore.promise;
        return { conversation_id: `conv-${memberId}`, response: `${name} AUTO_DONE`, workLog: [] };
      }
      if (ownCmd.includes("[UI_NON_AUTO]")) {
        uiStarted = true;
        await releaseUi.promise;
        return { conversation_id: `conv-${memberId}`, response: `${name} TAIL_NON_AUTO_DONE`, workLog: [] };
      }
      if (ownCmd.includes("[SAME_FIRST_AUTO]")) {
        sameMemberFirstStarted = true;
        await releaseSameFirst.promise;
        return { conversation_id: `conv-${memberId}`, response: "FIRST_AUTO_DONE", workLog: [] };
      }
      if (ownCmd.includes("[SAME_TAIL_NON_AUTO]")) {
        return { conversation_id: `conv-${memberId}`, response: "SAME_TAIL_DONE", workLog: [] };
      }
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    },
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Cross-member relay baton
    const c1 = mgr.createChat({
      title: "跨成员接力",
      defaultCwd: dir,
      initialRoles: [
        { role: "dev", label: "dev-core" },
        { role: "dev", label: "dev-ui" },
      ],
    });
    const devCore = mgr.getChat(c1.id).members.find((m) => m.label === "dev-core");
    const devUi = mgr.getChat(c1.id).members.find((m) => m.label === "dev-ui");

    const pCore = mgr._enqueueMemberTurn(c1.id, devCore.id, { triggerPrompt: "[CORE_AUTO]", fromLabel: "派发", isAutoHandoff: true });
    const pUi = mgr._enqueueMemberTurn(c1.id, devUi.id, { triggerPrompt: "[UI_NON_AUTO]", fromLabel: "同步", isAutoHandoff: false });
    await waitFor(() => coreStarted && uiStarted);

    releaseCore.resolve();
    await pCore;
    await waitFor(() => mgr._autoReflowState.getWaitBarrier(c1.id)?.reason === "auto_reflow_relay");
    assert.equal(modCalls, 0, "must not wake moderator before tail worker finishes");

    releaseUi.resolve();
    await pUi;
    await waitFor(() => modCalls === 1);
    assert.match(modPrompts[0], /TAIL_NON_AUTO_DONE/);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c1.id), false);

    // 2. Same-member queue tail relay baton
    const c2 = mgr.createChat({ title: "同成员队尾接力", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-core" }] });
    const core2 = mgr.getChat(c2.id).members.find((m) => m.label === "dev-core");
    const modBefore2 = modCalls;
    const p1 = mgr._enqueueMemberTurn(c2.id, core2.id, { triggerPrompt: "[SAME_FIRST_AUTO]", fromLabel: "派发", isAutoHandoff: true });
    await waitFor(() => sameMemberFirstStarted);
    const p2 = mgr._enqueueMemberTurn(c2.id, core2.id, { triggerPrompt: "[SAME_TAIL_NON_AUTO]", fromLabel: "同步", isAutoHandoff: false });
    releaseSameFirst.resolve();
    await p1;
    await p2;
    await waitFor(() => modCalls === modBefore2 + 1);
    assert.match(modPrompts[modPrompts.length - 1], /SAME_TAIL_DONE/);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c2.id), false);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Noise guards & abort/remove/archive boundaries behave strictly", async () => {
  const dir = makeTempDir("wb-reflow-guards-");
  const modPrompts = [];
  let modCalls = 0;
  let holdModStarted = false;
  let holdModReject = null;
  let holdWorkerStarted = false;
  let holdWorkerReject = null;
  const releaseWorkerModAsk = makeDeferred();

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      const ownCmd = prompt.split("=== 来自").pop() || prompt;
      if (role === "moderator") {
        modCalls += 1;
        modPrompts.push(ownCmd);
        if (ownCmd.includes("[MOD_ASK_USER]")) {
          return {
            conversation_id: `conv-${memberId}`,
            response: '请主人确认。\n```group-actions\n[{"type":"ask_user_question","questions":[{"header":"选择","question":"A还是B？","options":[{"label":"A"},{"label":"B"}]}]}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("[MOD_DISPATCH]")) {
          return {
            conversation_id: `conv-${memberId}`,
            response: '派给 dev-ui。\n```group-actions\n[{"type":"handoff","target":"dev-ui","message":"DISPATCHED_WORK"}]\n```',
            workLog: [],
          };
        }
        if (ownCmd.includes("[MOD_HOLD_FOR_ABORT]")) {
          return await new Promise((_res, rej) => {
            holdModStarted = true;
            holdModReject = rej;
          });
        }
        return { conversation_id: `conv-${memberId}`, response: "主管理已处理。", workLog: [] };
      }

      if (ownCmd.includes("[DIRECT_SIMPLE_Q]")) {
        return { conversation_id: `conv-${memberId}`, response: "直接回答主人问题。", workLog: [] };
      }
      if (ownCmd.includes("[WORKER_ASK_Q]")) {
        return {
          conversation_id: `conv-${memberId}`,
          response: '需要主人拍板。\n```group-actions\n[{"type":"ask_user_question","questions":[{"header":"方案","question":"选哪个？","options":[{"label":"X"},{"label":"Y"}]}]}]\n```',
          workLog: [],
        };
      }
      if (ownCmd.includes("[WORKER_WHILE_MOD_ASK]")) {
        await releaseWorkerModAsk.promise;
        return { conversation_id: `conv-${memberId}`, response: "后台同步完成。", workLog: [] };
      }
      if (ownCmd.includes("[WORKER_HOLD_ABORT]")) {
        return await new Promise((_res, rej) => {
          holdWorkerStarted = true;
          holdWorkerReject = rej;
        });
      }
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    },
    async abortTurn(reason) {
      const err = new Error(reason || "aborted");
      err.aborted = true;
      err.code = "TURN_ABORTED";
      if (role === "moderator" && holdModReject) {
        const rej = holdModReject;
        holdModReject = null;
        rej(err);
      } else if (role !== "moderator" && holdWorkerReject) {
        const rej = holdWorkerReject;
        holdWorkerReject = null;
        rej(err);
      }
    },
    close() {},
    async closeAndWait() {
      if (role !== "moderator" && holdWorkerReject) {
        const err = new Error("session closed");
        err.aborted = true;
        err.code = "TURN_ABORTED";
        const rej = holdWorkerReject;
        holdWorkerReject = null;
        rej(err);
      }
    },
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // 1. Idle group owner direct @dev-ui never wakes moderator
    const c1 = mgr.createChat({ title: "防噪1", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    await mgr.sendOwnerMessage(c1.id, "@dev-ui [DIRECT_SIMPLE_Q]");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(modCalls, 0);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c1.id), false);

    // 2. Worker ask_user_question clears armed barrier and never wakes moderator
    const dev1 = mgr.getChat(c1.id).members.find((m) => m.label === "dev-ui");
    mgr._autoReflowState.armWaitBarrier(c1.id, { reason: "moderator_yield", armedAt: Date.now() });
    await mgr._enqueueMemberTurn(c1.id, dev1.id, { triggerPrompt: "[WORKER_ASK_Q]", fromLabel: "派发", isAutoHandoff: false });
    await waitFor(() => (mgr.getChat(c1.id).pendingQuestions || []).length === 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(modCalls, 0);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c1.id), false);

    // 3. Moderator ask_user_question while worker is running does NOT arm barrier
    const c2 = mgr.createChat({ title: "防噪2", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const dev2 = mgr.getChat(c2.id).members.find((m) => m.label === "dev-ui");
    const pW2 = mgr._enqueueMemberTurn(c2.id, dev2.id, { triggerPrompt: "[WORKER_WHILE_MOD_ASK]", fromLabel: "同步", isAutoHandoff: false });
    await mgr.sendOwnerMessage(c2.id, "[MOD_ASK_USER]");
    await waitFor(() => (mgr.getChat(c2.id).pendingQuestions || []).length === 1);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c2.id), false);
    const modBeforeW2 = modCalls;
    releaseWorkerModAsk.resolve();
    await pW2;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(modCalls, modBeforeW2);

    // 4. Moderator handoff does NOT arm redundant barrier, batch wakes mod exactly once
    const c3 = mgr.createChat({ title: "防噪3", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const modBefore3 = modCalls;
    await mgr.sendOwnerMessage(c3.id, "[MOD_DISPATCH]");
    await waitFor(() => modCalls === modBefore3 + 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(modCalls, modBefore3 + 2);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c3.id), false);

    // 5. Last in-flight worker aborted with waitBarrier armed -> fallback notifies moderator and consumes barrier
    const c4 = mgr.createChat({ title: "Abort边界", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const dev4 = mgr.getChat(c4.id).members.find((m) => m.label === "dev-ui");
    const modBefore4 = modCalls;
    const pHold = mgr._enqueueMemberTurn(c4.id, dev4.id, { triggerPrompt: "[WORKER_HOLD_ABORT]", fromLabel: "同步", isAutoHandoff: false });
    await waitFor(() => holdWorkerStarted);
    mgr._autoReflowState.armWaitBarrier(c4.id, { reason: "moderator_yield", armedAt: Date.now() });
    await mgr.abortMemberTurn(c4.id, dev4.id, "主人手动叫停");
    await pHold.catch(() => {});
    await waitFor(() => modCalls === modBefore4 + 1);
    assert.match(modPrompts[modPrompts.length - 1], /主人手动叫停/);
    assert.match(modPrompts[modPrompts.length - 1], /勿擅自重启/);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c4.id), false);

    // 6. Last in-flight worker removed with waitBarrier armed -> fallback notifies moderator
    const c5 = mgr.createChat({ title: "Remove边界", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const dev5 = mgr.getChat(c5.id).members.find((m) => m.label === "dev-ui");
    const modBefore5 = modCalls;
    holdWorkerStarted = false;
    const pHold5 = mgr._enqueueMemberTurn(c5.id, dev5.id, { triggerPrompt: "[WORKER_HOLD_ABORT]", fromLabel: "同步", isAutoHandoff: false });
    await waitFor(() => holdWorkerStarted);
    mgr._autoReflowState.armWaitBarrier(c5.id, { reason: "moderator_yield", armedAt: Date.now() });
    await mgr.removeMember(c5.id, dev5.id, { reason: "手动移出角色" });
    await pHold5.catch(() => {});
    await waitFor(() => modCalls === modBefore5 + 1);
    assert.match(modPrompts[modPrompts.length - 1], /手动移出角色/);
    assert.match(modPrompts[modPrompts.length - 1], /已移出/);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c5.id), false);

    // 7. abortMemberTurn(moderator) clears waitBarrier and modTurnSnapshot
    const c6 = mgr.createChat({ title: "ModAbort边界", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const mod6 = mgr.getChat(c6.id).members.find((m) => m.role === "moderator");
    const pModHold = mgr.sendOwnerMessage(c6.id, "[MOD_HOLD_FOR_ABORT]");
    await waitFor(() => holdModStarted);
    mgr._autoReflowState.armWaitBarrier(c6.id, { reason: "auto_reflow_relay", armedAt: Date.now() });
    await mgr.abortMemberTurn(c6.id, mod6.id, "取消主管理");
    await pModHold.catch(() => {});
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c6.id), false);
    assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(c6.id), false);

    // 8. _supersedeActiveBatchesForChat / archive clears waitBarrier and snapshot
    mgr._autoReflowState.armWaitBarrier(c6.id, { reason: "moderator_yield", armedAt: Date.now() });
    mgr._autoReflowState.beginModeratorTurn(c6.id, { turnSeq: 99 });
    mgr._supersedeActiveBatchesForChat(c6.id, { persist: false });
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c6.id), false);
    assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(c6.id), false);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Concurrent independent owner questions to moderator and @dev-ui never arm barrier or wake moderator", async () => {
  const dir = makeTempDir("wb-concurrent-independent-");
  let modCalls = 0;
  let modHoldStarted = false;
  let devHoldStarted = false;
  let releaseMod = makeDeferred();
  let releaseDev = makeDeferred();

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      const ownCmd = prompt.split("=== 来自").pop() || prompt;
      if (role === "moderator") {
        modCalls += 1;
        if (ownCmd.includes("[OWNER_MOD_Q]")) {
          modHoldStarted = true;
          await releaseMod.promise;
          return { conversation_id: `conv-${memberId}`, response: "主管理独立回答完毕。", workLog: [] };
        }
        return { conversation_id: `conv-${memberId}`, response: "unexpected wakeup", workLog: [] };
      }
      if (ownCmd.includes("[OWNER_DEV_Q]")) {
        devHoldStarted = true;
        await releaseDev.promise;
        return { conversation_id: `conv-${memberId}`, response: "dev-ui 独立回答完毕。", workLog: [] };
      }
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    },
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // Case 1: @dev-ui finishes BEFORE moderator finishes
    const c1 = mgr.createChat({ title: "并发独立-dev先完", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const pMod1 = mgr.sendOwnerMessage(c1.id, "[OWNER_MOD_Q]");
    await waitFor(() => modHoldStarted);
    assert.equal(mgr._autoReflowState.getModeratorTurnSnapshot(c1.id)?.hadActiveWorkersAtStart, false);
    assert.equal(mgr._autoReflowState.getModeratorTurnSnapshot(c1.id)?.isAutoHandoffTurn, false);
    const pDev1 = mgr.sendOwnerMessage(c1.id, "@dev-ui [OWNER_DEV_Q]");
    await waitFor(() => devHoldStarted);
    releaseDev.resolve();
    await pDev1;
    releaseMod.resolve();
    await pMod1;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(modCalls, 1, "dev-ui finishing before moderator must not trigger catch-up wakeup");
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c1.id), false);

    // Case 2: @dev-ui finishes AFTER moderator finishes
    modHoldStarted = false;
    devHoldStarted = false;
    releaseMod = makeDeferred();
    releaseDev = makeDeferred();
    const c2 = mgr.createChat({ title: "并发独立-dev后完", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const pMod2 = mgr.sendOwnerMessage(c2.id, "[OWNER_MOD_Q]");
    await waitFor(() => modHoldStarted);
    const pDev2 = mgr.sendOwnerMessage(c2.id, "@dev-ui [OWNER_DEV_Q]");
    await waitFor(() => devHoldStarted);
    releaseMod.resolve();
    await pMod2;
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c2.id), false, "ordinary moderator turn must not arm barrier for concurrent @dev-ui");
    releaseDev.resolve();
    await pDev2;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(modCalls, 2, "dev-ui finishing after moderator must not wake moderator");
    assert.equal(mgr._autoReflowState.hasWaitBarrier(c2.id), false);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Scenario D & F: pending auto-reflow abandoned due to active worker relays via auto_reflow_relay, and non-abort moderator error restores relay barrier", async () => {
  const dir = makeTempDir("wb-scenario-df-");
  const modPrompts = [];
  let modCalls = 0;
  let modHoldStarted = false;
  let releaseMod = makeDeferred();
  let uiStarted = false;
  let releaseUi = makeDeferred();
  let shouldThrowModErr = false;

  const sessionFactory = ({ role, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      const ownCmd = prompt.split("=== 来自").pop() || prompt;
      if (role === "moderator") {
        modCalls += 1;
        modPrompts.push(ownCmd);
        if (ownCmd.includes("[MOD_BUSY_D]")) {
          modHoldStarted = true;
          await releaseMod.promise;
          return { conversation_id: `conv-${memberId}`, response: "无关主管理回合结束。", workLog: [] };
        }
        if (ownCmd.includes("[MOD_ERR_F]")) {
          modHoldStarted = true;
          await releaseMod.promise;
          if (shouldThrowModErr) throw new Error("transient upstream error");
          return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
        }
        return { conversation_id: `conv-${memberId}`, response: "主管理已收到接力回流。", workLog: [] };
      }
      if (ownCmd.includes("[CORE_AUTO_D]")) {
        return { conversation_id: `conv-${memberId}`, response: "CORE_D_DONE", workLog: [] };
      }
      if (ownCmd.includes("[UI_LATE_D]") || ownCmd.includes("[UI_HOLD_F]")) {
        uiStarted = true;
        await releaseUi.promise;
        return { conversation_id: `conv-${memberId}`, response: "UI_FINAL_DONE", workLog: [] };
      }
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    },
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    // Scenario D: dev-core(auto) sets _pendingAutoReflows while mod busy -> dev-ui(non-auto) starts before mod ends
    // -> mod ends, flushes nothing, must hand relay baton to auto_reflow_relay -> dev-ui finishes -> mod wakes!
    const cd = mgr.createChat({
      title: "ScenarioD",
      defaultCwd: dir,
      initialRoles: [
        { role: "dev", label: "dev-core" },
        { role: "dev", label: "dev-ui" },
      ],
    });
    const coreD = mgr.getChat(cd.id).members.find((m) => m.label === "dev-core");
    const uiD = mgr.getChat(cd.id).members.find((m) => m.label === "dev-ui");

    const pModD = mgr.sendOwnerMessage(cd.id, "[MOD_BUSY_D]");
    await waitFor(() => modHoldStarted);
    await mgr._enqueueMemberTurn(cd.id, coreD.id, { triggerPrompt: "[CORE_AUTO_D]", fromLabel: "派发", isAutoHandoff: true });
    await waitFor(() => mgr._pendingAutoReflows.has(cd.id));
    const pUiD = mgr._enqueueMemberTurn(cd.id, uiD.id, { triggerPrompt: "[UI_LATE_D]", fromLabel: "同步", isAutoHandoff: false });
    await waitFor(() => uiStarted);

    releaseMod.resolve();
    await pModD;
    await waitFor(() => mgr._autoReflowState.getWaitBarrier(cd.id)?.reason === "auto_reflow_relay");
    assert.equal(mgr._pendingAutoReflows.has(cd.id), false);

    releaseUi.resolve();
    await pUiD;
    await waitFor(() => modCalls === 2);
    assert.match(modPrompts[1], /子角色完工自动回流/);
    assert.match(modPrompts[1], /UI_FINAL_DONE/);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(cd.id), false);

    // Scenario F: existing auto_reflow_relay barrier survives a non-abort moderator turn failure
    modHoldStarted = false;
    uiStarted = false;
    shouldThrowModErr = true;
    releaseMod = makeDeferred();
    releaseUi = makeDeferred();
    const cf = mgr.createChat({ title: "ScenarioF", defaultCwd: dir, initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const uiF = mgr.getChat(cf.id).members.find((m) => m.label === "dev-ui");
    const modBeforeF = modCalls;

    const pUiF = mgr._enqueueMemberTurn(cf.id, uiF.id, { triggerPrompt: "[UI_HOLD_F]", fromLabel: "同步", isAutoHandoff: false });
    await waitFor(() => uiStarted);
    mgr._autoReflowState.armWaitBarrier(cf.id, { reason: "auto_reflow_relay", armedAt: Date.now() });

    const pModF = mgr.sendOwnerMessage(cf.id, "[MOD_ERR_F]");
    await waitFor(() => modHoldStarted);
    releaseMod.resolve();
    await pModF.catch(() => {});

    assert.equal(
      mgr._autoReflowState.getWaitBarrier(cf.id)?.reason,
      "auto_reflow_relay",
      "non-abort moderator error must restore pre-existing relay barrier",
    );
    releaseUi.resolve();
    await pUiF;
    await waitFor(() => modCalls === modBeforeF + 2);
    assert.match(modPrompts[modPrompts.length - 1], /UI_FINAL_DONE/);
    assert.equal(mgr._autoReflowState.hasWaitBarrier(cf.id), false);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AutoReflowState.evaluateModeratorZombieRecovery covers eligibility, orphan barrier cleanup, and guard rails", () => {
  const st = new AutoReflowState();
  const chatId = "chat_zombie_eval";

  // 1. Restored savedWaitBarrier with active worker keeps barrier intact
  st.armWaitBarrier(chatId, { reason: "moderator_yield", armedAt: 100 });
  const snapActive = st.beginModeratorTurn(chatId, { turnSeq: 1, hadActiveWorkersAtStart: true });
  const finishedActive = st.finishModeratorTurn(chatId, 1, { restoreBarrier: true });
  assert.equal(finishedActive, snapActive);
  assert.equal(st.getWaitBarrier(chatId)?.reason, "moderator_yield");
  assert.deepEqual(
    st.evaluateModeratorZombieRecovery({
      chatId,
      snapshot: finishedActive,
      canRestoreBarrier: true,
      hasActiveWorkers: true,
    }),
    { action: "none", clearBarrier: false, clearStaleDeferredFallback: false, snapshot: finishedActive },
  );

  // 2. Restored savedWaitBarrier with no active workers/batches/pending/unobserved clears ONLY that orphan barrier
  const orphanDecision = st.evaluateModeratorZombieRecovery({
    chatId,
    snapshot: finishedActive,
    canRestoreBarrier: true,
    hasActiveWorkers: false,
    hasRunningBatches: false,
    hasPendingReflow: false,
  });
  assert.equal(orphanDecision.action, "clear_orphan_barrier");
  assert.equal(orphanDecision.clearBarrier, true);
  assert.equal(orphanDecision.clearStaleDeferredFallback, false);

  // Stale deferredBatchFallback with no active workers/batches must NOT block clear_orphan_barrier
  const staleDeferredDecision = st.evaluateModeratorZombieRecovery({
    chatId,
    snapshot: finishedActive,
    canRestoreBarrier: true,
    hasActiveWorkers: false,
    hasRunningBatches: false,
    hasPendingReflow: true,
    hasDeferredBatchFallback: true,
  });
  assert.equal(staleDeferredDecision.action, "clear_orphan_barrier");
  assert.equal(staleDeferredDecision.clearBarrier, true);
  assert.equal(staleDeferredDecision.clearStaleDeferredFallback, true);

  // Live deferredBatchFallback with active workers/batches MUST be kept intact
  assert.deepEqual(
    st.evaluateModeratorZombieRecovery({
      chatId,
      snapshot: finishedActive,
      canRestoreBarrier: true,
      hasActiveWorkers: true,
      hasPendingReflow: true,
      hasDeferredBatchFallback: true,
    }),
    { action: "none", clearBarrier: false, clearStaleDeferredFallback: false, snapshot: finishedActive },
  );

  // Does not clear if a different barrier instance replaced it
  st.armWaitBarrier(chatId, { reason: "auto_reflow_relay", armedAt: 200 });
  assert.equal(
    st.evaluateModeratorZombieRecovery({
      chatId,
      snapshot: finishedActive,
      canRestoreBarrier: true,
      hasActiveWorkers: false,
    }).action,
    "none",
  );

  // Does not clear if hasPendingReflow is true
  st._waitBarriers.set(chatId, finishedActive.savedWaitBarrier);
  assert.equal(
    st.evaluateModeratorZombieRecovery({
      chatId,
      snapshot: finishedActive,
      canRestoreBarrier: true,
      hasActiveWorkers: false,
      hasPendingReflow: true,
    }).action,
    "none",
  );

  // 3. Unobserved completions trigger reflow when eligible (savedWaitBarrier / hadActiveWorkersAtStart / isAutoHandoffTurn / auto worker)
  st.clearChat(chatId);
  st.beginModeratorTurn(chatId, { turnSeq: 2, hadActiveWorkersAtStart: false, isAutoHandoffTurn: false });
  st.recordWorkerCompletionDuringModeratorTurn(chatId, { memberId: "w1", memberLabel: "dev-1", isAutoHandoff: false });
  const snapIdle = st.finishModeratorTurn(chatId, 2, { restoreBarrier: true });
  assert.equal(
    st.evaluateModeratorZombieRecovery({ chatId, snapshot: snapIdle, canRestoreBarrier: true }).action,
    "none",
    "idle ordinary turn must not wake for concurrent non-auto worker",
  );

  st.beginModeratorTurn(chatId, { turnSeq: 3, hadActiveWorkersAtStart: false, isAutoHandoffTurn: false });
  st.recordWorkerCompletionDuringModeratorTurn(chatId, { memberId: "w2", memberLabel: "dev-auto", isAutoHandoff: true });
  const snapAutoWorker = st.finishModeratorTurn(chatId, 3, { restoreBarrier: true });
  const autoWorkerDecision = st.evaluateModeratorZombieRecovery({ chatId, snapshot: snapAutoWorker, canRestoreBarrier: true });
  assert.equal(autoWorkerDecision.action, "reflow_unobserved");
  assert.equal(autoWorkerDecision.lastCompletion.memberId, "w2");
  assert.equal(autoWorkerDecision.clearBarrier, true);

  st.beginModeratorTurn(chatId, { turnSeq: 4, hadActiveWorkersAtStart: true, isAutoHandoffTurn: false });
  st.recordWorkerCompletionDuringModeratorTurn(chatId, { memberId: "w3", memberLabel: "dev-3", isAutoHandoff: false });
  const snapHadWorkers = st.finishModeratorTurn(chatId, 4, { restoreBarrier: true });
  assert.equal(
    st.evaluateModeratorZombieRecovery({ chatId, snapshot: snapHadWorkers, canRestoreBarrier: true }).action,
    "reflow_unobserved",
  );

  st.beginModeratorTurn(chatId, { turnSeq: 5, hadActiveWorkersAtStart: false, isAutoHandoffTurn: true });
  st.recordWorkerCompletionDuringModeratorTurn(chatId, { memberId: "w4", memberLabel: "dev-4", isAutoHandoff: false });
  const snapAutoTurn = st.finishModeratorTurn(chatId, 5, { restoreBarrier: true });
  assert.equal(
    st.evaluateModeratorZombieRecovery({ chatId, snapshot: snapAutoTurn, canRestoreBarrier: true }).action,
    "reflow_unobserved",
  );

  // 4. Guards: !canRestoreBarrier, skipDrain, queuedLen > 0, active mismatched moderator turn
  assert.equal(
    st.evaluateModeratorZombieRecovery({ chatId, snapshot: snapAutoTurn, canRestoreBarrier: false }).action,
    "none",
  );
  assert.equal(
    st.evaluateModeratorZombieRecovery({ chatId, snapshot: snapAutoTurn, canRestoreBarrier: true, skipDrain: true }).action,
    "none",
  );
  assert.equal(
    st.evaluateModeratorZombieRecovery({ chatId, snapshot: snapAutoTurn, canRestoreBarrier: true, queuedLen: 1 }).action,
    "none",
  );
  st.beginModeratorTurn(chatId, { turnSeq: 99 });
  assert.equal(
    st.evaluateModeratorZombieRecovery({ chatId, snapshot: snapAutoTurn, canRestoreBarrier: true }).action,
    "none",
  );

  // 5. clearWaitBarrier clears BOTH active barrier and savedWaitBarrier on in-flight moderator snapshot
  st.clearChat(chatId);
  assert.equal(st.clearWaitBarrier(chatId), false);
  st.armWaitBarrier(chatId, { reason: "moderator_yield", armedAt: 300 });
  st.beginModeratorTurn(chatId, { turnSeq: 100, hadActiveWorkersAtStart: true });
  assert.equal(st.hasWaitBarrier(chatId), false);
  assert.equal(st.getModeratorTurnSnapshot(chatId)?.savedWaitBarrier?.reason, "moderator_yield");
  assert.equal(st.clearWaitBarrier(chatId), true);
  assert.equal(st.getModeratorTurnSnapshot(chatId)?.savedWaitBarrier, null);
  assert.equal(st.clearWaitBarrier(chatId), false);
  st.finishModeratorTurn(chatId, 100, { restoreBarrier: true });
  assert.equal(st.hasWaitBarrier(chatId), false, "finishModeratorTurn must not resurrect cleared savedWaitBarrier");
});
