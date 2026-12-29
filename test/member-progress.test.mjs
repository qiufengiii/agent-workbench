import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ROLE_PHASE_TEMPLATES,
  classifyWorkLogActivity,
  computeMemberProgress,
  formatProgressInlineSummary,
  getRolePhaseTemplate,
  normalizePlanSteps,
  sanitizeMemberProgress,
} from "../src/member-progress.mjs";
import {
  AgyStreamSession,
  extractPlanStepsFromTool,
  isPlanStepsToolName,
} from "../src/agy-pool.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { ContextDeltaTracker } from "../src/collab/context-delta.mjs";

function makeTempDir(prefix = "wb-progress-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

test("Exact checklist mode (source='steps') computes accurate percent, active step, remaining summary, and terminal states", () => {
  // 1. In-progress checklist (5 steps: 2 done, 1 in_progress, 2 pending)
  const p1 = computeMemberProgress({
    role: "dev",
    busy: true,
    lastActivity: "正在编辑 src/ui/app.js",
    planSteps: [
      { title: "核对接口契约", status: "done" },
      { title: "实现进度引擎", status: "completed" },
      { title: "接入事件推送", status: "in_progress" },
      { title: "补写单元测试", status: "pending" },
      { title: "回归自测交付", status: "pending" },
    ],
  });
  // (2 + 0.45) / 5 = 49%
  assert.equal(p1.source, "steps");
  assert.equal(p1.status, "running");
  assert.equal(p1.percent, 49);
  assert.equal(p1.currentStepIndex, 3);
  assert.equal(p1.totalSteps, 5);
  assert.equal(p1.completedSteps, 2);
  assert.equal(p1.remainingSteps, 3);
  assert.equal(p1.remainingAfterCurrent, 2);
  assert.equal(p1.currentStepTitle, "接入事件推送");
  assert.equal(p1.currentDetail, "正在编辑 src/ui/app.js");
  assert.equal(p1.remainingSummary, "还差 2 步：补写单元测试、回归自测交付");
  assert.deepEqual(
    p1.steps.map((s) => s.status),
    ["done", "done", "active", "pending", "pending"],
  );
  assert.equal(formatProgressInlineSummary(p1), "49% · 第3/5步: 接入事件推送, 还差2步");

  // 2. Last step active (4 done/skipped, 1 pending -> promoted to active)
  const pLast = computeMemberProgress({
    role: "dev",
    busy: true,
    planSteps: [
      { title: "步骤1", status: "done" },
      { title: "步骤2", status: "skipped" },
      { title: "步骤3", status: "done" },
      { title: "步骤4", status: "done" },
      { title: "步骤5", status: "pending" },
    ],
  });
  // (4 + 0.45) / 5 = 89%
  assert.equal(pLast.percent, 89);
  assert.equal(pLast.currentStepIndex, 5);
  assert.equal(pLast.remainingSteps, 1);
  assert.equal(pLast.remainingAfterCurrent, 0);
  assert.equal(pLast.remainingSummary, "最后一步，即将完成");
  assert.equal(pLast.steps[4].status, "active");

  // 3. All steps marked done while still running -> capped at 96%
  const pAllDoneRunning = computeMemberProgress({
    role: "dev",
    busy: true,
    planSteps: [
      { title: "步骤1", status: "done" },
      { title: "步骤2", status: "done" },
    ],
  });
  assert.equal(pAllDoneRunning.percent, 96);
  assert.equal(pAllDoneRunning.status, "running");
  assert.equal(pAllDoneRunning.remainingSteps, 0);

  // 4. Terminal done -> 100%, all steps done
  const pDone = computeMemberProgress({
    role: "dev",
    busy: false,
    terminalState: "done",
    planSteps: p1.steps,
  });
  assert.equal(pDone.status, "done");
  assert.equal(pDone.percent, 100);
  assert.equal(pDone.completedSteps, 5);
  assert.equal(pDone.remainingSteps, 0);
  assert.equal(pDone.remainingAfterCurrent, 0);
  assert.equal(pDone.remainingSummary, "已完成全部 5 步");
  assert.equal(pDone.steps.every((s) => s.status === "done"), true);

  // 5. Terminal error & aborted preserve stopped step marked failed
  const pErr = computeMemberProgress({
    role: "dev",
    busy: false,
    terminalState: "error",
    detail: "单测失败",
    planSteps: p1.steps,
    prevProgress: p1,
  });
  assert.equal(pErr.status, "error");
  assert.equal(pErr.percent, 49);
  assert.equal(pErr.currentStepIndex, 3);
  assert.equal(pErr.steps[2].status, "failed");
  assert.equal(pErr.currentDetail, "单测失败");

  const pAbort = computeMemberProgress({
    role: "dev",
    busy: false,
    terminalState: "aborted",
    detail: "用户手动中止",
    planSteps: p1.steps,
    prevProgress: p1,
  });
  assert.equal(pAbort.status, "aborted");
  assert.equal(pAbort.percent, 49);
  assert.equal(pAbort.steps[2].status, "failed");
  assert.match(pAbort.remainingSummary, /已中止/);
});

test("All LLM roles (dev/qa/mr_review peer/custom/moderator) use real activity progress without hardcoded phase templates", () => {
  // Only mr_gateway retains a role phase template
  assert.deepEqual(Object.keys(ROLE_PHASE_TEMPLATES), ["mr_gateway"]);
  for (const [role, engine] of [
    ["dev", "agy"],
    ["qa", "agy"],
    ["mr_review", "agy"],
    ["mr_review", "peer_review"],
    ["custom", "agy"],
    ["moderator", "agy"],
  ]) {
    assert.deepEqual(getRolePhaseTemplate(role, engine), [], `${role}/${engine} must have no phase template`);

    // Running (empty workLog, depsWarming, and active workLog)
    const runEmpty = computeMemberProgress({ role, engine, busy: true, depsWarming: true, workLog: [] });
    assert.equal(runEmpty.source, "activity");
    assert.equal(runEmpty.status, "running");
    assert.equal(runEmpty.percent, null);
    assert.deepEqual(runEmpty.steps, []);
    assert.equal(runEmpty.totalSteps, 0);
    assert.equal(runEmpty.currentStepIndex, 0);
    assert.equal(runEmpty.currentStepTitle, "");
    assert.equal(runEmpty.remainingSummary, "");

    const runWithLog = computeMemberProgress({
      role,
      engine,
      busy: true,
      lastActivity: "正在读取 src/app.js",
      workLog: [
        { kind: "tool", toolName: "read_file", target: "src/app.js", state: "done" },
        { kind: "tool", toolName: "edit_file", target: "src/app.js", state: "done" },
        { kind: "tool", toolName: "run_command", rawCommand: "node --test test/app.test.mjs", state: "done" },
      ],
      prevProgress: runEmpty,
    });
    assert.equal(runWithLog.source, "activity");
    assert.equal(runWithLog.status, "running");
    assert.equal(runWithLog.percent, null);
    assert.deepEqual(runWithLog.steps, []);
    assert.equal(runWithLog.currentDetail, "正在读取 src/app.js");
    assert.equal(formatProgressInlineSummary(runWithLog), "正在读取 src/app.js");
    assert.doesNotMatch(formatProgressInlineSummary(runWithLog), /%|第\d+\/\d+步/);

    // Queued
    const queued = computeMemberProgress({ role, engine, busy: false, pendingCount: 2 });
    assert.equal(queued.source, "activity");
    assert.equal(queued.status, "queued");
    assert.equal(queued.percent, null);
    assert.deepEqual(queued.steps, []);
    assert.equal(queued.currentDetail, "排队等待处理（2 条待处理）");
    assert.equal(formatProgressInlineSummary(queued), "排队中");

    // Done + idle-after-done
    const done = computeMemberProgress({ role, engine, busy: false, terminalState: "done", prevProgress: runWithLog });
    assert.equal(done.source, "activity");
    assert.equal(done.status, "done");
    assert.equal(done.percent, null);
    assert.deepEqual(done.steps, []);
    assert.equal(formatProgressInlineSummary(done), "");

    const idleAfterDone = computeMemberProgress({ role, engine, busy: false, pendingCount: 0, prevProgress: done });
    assert.equal(idleAfterDone.source, "activity");
    assert.equal(idleAfterDone.status, "done");
    assert.equal(idleAfterDone.percent, null);
    assert.deepEqual(idleAfterDone.steps, []);

    // Aborted & error
    const aborted = computeMemberProgress({
      role,
      engine,
      busy: false,
      terminalState: "aborted",
      detail: "用户手动中止",
      prevProgress: runWithLog,
    });
    assert.equal(aborted.source, "activity");
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.percent, null);
    assert.deepEqual(aborted.steps, []);
    assert.equal(aborted.currentDetail, "用户手动中止");
    assert.equal(formatProgressInlineSummary(aborted), "已中止: 用户手动中止");

    const errored = computeMemberProgress({
      role,
      engine,
      busy: false,
      terminalState: "error",
      detail: "执行超时",
      prevProgress: runWithLog,
    });
    assert.equal(errored.source, "activity");
    assert.equal(errored.status, "error");
    assert.equal(errored.percent, null);
    assert.deepEqual(errored.steps, []);
    assert.equal(errored.currentDetail, "执行超时");
    assert.equal(formatProgressInlineSummary(errored), "执行失败: 执行超时");

    // Explicit planSteps still produce real checklist (source='steps')
    const withSteps = computeMemberProgress({
      role,
      engine,
      busy: true,
      lastActivity: "执行真实步骤",
      planSteps: [
        { title: "核对代码", status: "done" },
        { title: "实现改动", status: "in_progress" },
        { title: "运行验证", status: "pending" },
      ],
    });
    assert.equal(withSteps.source, "steps");
    assert.equal(withSteps.status, "running");
    assert.equal(withSteps.percent, 48);
    assert.equal(withSteps.totalSteps, 3);
    assert.equal(withSteps.currentStepIndex, 2);
    assert.equal(withSteps.currentStepTitle, "实现改动");
  }

  // mr_gateway retains its 5-step template
  assert.equal(getRolePhaseTemplate("mr_review", "mr_gateway").length, 5);
  assert.deepEqual(getRolePhaseTemplate("mr_review", "mr_gateway"), ROLE_PHASE_TEMPLATES.mr_gateway);

  // Legacy source='phase' snapshots are downgraded cleanly for non-mr_gateway roles
  const legacyPhaseDone = {
    source: "phase",
    status: "done",
    percent: 100,
    totalSteps: 5,
    currentStepIndex: 5,
    currentStepTitle: "汇总交付",
    steps: [{ title: "准备上下文", status: "done" }],
    currentDetail: "已完成",
    updatedAt: 12345,
  };
  for (const role of ["dev", "qa", "mr_review", "custom", "moderator"]) {
    const idleDowngraded = computeMemberProgress({
      role,
      engine: "agy",
      busy: false,
      pendingCount: 0,
      prevProgress: legacyPhaseDone,
    });
    assert.equal(idleDowngraded.source, "activity");
    assert.equal(idleDowngraded.status, "done");
    assert.equal(idleDowngraded.percent, null);
    assert.deepEqual(idleDowngraded.steps, []);
    assert.equal(idleDowngraded.currentStepTitle, "");
    assert.equal(idleDowngraded.remainingSummary, "");
    assert.equal(idleDowngraded.updatedAt, 12345);
  }
  const legacyPhaseIdle = sanitizeMemberProgress(
    { source: "phase", status: "idle", percent: 0, totalSteps: 5, steps: [{ title: "准备上下文", status: "pending" }] },
    { role: "dev", engine: "agy" },
  );
  assert.equal(legacyPhaseIdle.source, "idle");
  assert.equal(legacyPhaseIdle.percent, 0);
  assert.deepEqual(legacyPhaseIdle.steps, []);

  // Checklist error must not borrow stale percentage from a legacy phase snapshot
  const checklistErrAfterPhase = computeMemberProgress({
    role: "dev",
    busy: false,
    terminalState: "error",
    detail: "测试失败",
    planSteps: [
      { title: "步骤1", status: "pending" },
      { title: "步骤2", status: "pending" },
    ],
    prevProgress: { source: "phase", status: "running", percent: 88, totalSteps: 5, steps: [] },
  });
  assert.equal(checklistErrAfterPhase.source, "steps");
  assert.equal(checklistErrAfterPhase.percent, 0);
  assert.equal(checklistErrAfterPhase.steps[0].status, "failed");

  // Legacy phase template currentDetail is scrubbed while real error detail is preserved
  const scrubbedErr = sanitizeMemberProgress(
    {
      source: "phase",
      status: "error",
      percent: 40,
      totalSteps: 5,
      currentStepIndex: 2,
      currentStepTitle: "编写修改",
      currentDetail: "勘察代码",
      steps: [{ title: "准备上下文", status: "done" }],
    },
    { role: "dev", engine: "agy" },
  );
  assert.equal(scrubbedErr.source, "activity");
  assert.equal(scrubbedErr.percent, null);
  assert.equal(scrubbedErr.currentDetail, "执行失败");

  const scrubbedRunning = sanitizeMemberProgress(
    {
      source: "phase",
      status: "running",
      percent: 45,
      totalSteps: 5,
      currentStepIndex: 2,
      currentStepTitle: "勘察代码",
      currentDetail: "勘察代码",
      steps: [{ title: "勘察代码", status: "active" }],
    },
    { role: "dev", engine: "agy" },
  );
  assert.equal(scrubbedRunning.currentDetail, "正在思考…");

  const scrubbedQueued = sanitizeMemberProgress(
    {
      source: "phase",
      status: "queued",
      percent: 0,
      totalSteps: 5,
      currentStepTitle: "准备上下文",
      currentDetail: "准备上下文",
      steps: [],
    },
    { role: "dev", engine: "agy" },
  );
  assert.equal(scrubbedQueued.currentDetail, "排队等待处理");

  const keptRealErr = sanitizeMemberProgress(
    {
      source: "phase",
      status: "error",
      percent: 40,
      totalSteps: 5,
      currentStepIndex: 2,
      currentStepTitle: "勘察代码",
      currentDetail: "模拟编译失败",
      steps: [],
    },
    { role: "dev", engine: "agy" },
  );
  assert.equal(keptRealErr.currentDetail, "模拟编译失败");

  // formatProgressInlineSummary & ContextDeltaTracker defend against legacy source='phase' snapshots
  assert.equal(
    formatProgressInlineSummary({
      source: "phase",
      status: "running",
      percent: 45,
      totalSteps: 5,
      currentStepIndex: 2,
      currentStepTitle: "勘察代码",
      currentDetail: "勘察代码",
    }),
    "正在思考…",
  );
  assert.equal(formatProgressInlineSummary(legacyPhaseDone), "");
  assert.equal(formatProgressInlineSummary(scrubbedErr), "执行失败");
  assert.equal(formatProgressInlineSummary(keptRealErr), "执行失败: 模拟编译失败");

  const tracker = new ContextDeltaTracker();
  const snap = tracker.buildSnapshot({
    chat: {
      id: "chat_legacy_ctx",
      title: "Legacy Defense",
      members: [
        { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" },
        { id: "m_dev_run", role: "dev", label: "研发A", roleTag: "研发", status: "running" },
        { id: "m_dev_done", role: "dev", label: "研发B", roleTag: "研发", status: "idle" },
        { id: "m_dev_err", role: "dev", label: "研发C", roleTag: "研发", status: "error" },
      ],
      timeline: [],
    },
    member: { id: "m_mod", role: "moderator", label: "主管理" },
    runtimeLookup: (_cid, mid) => {
      if (mid === "m_dev_run") {
        return {
          busy: true,
          lastActivity: "正在读取 src/a.mjs",
          progress: {
            source: "phase",
            status: "running",
            percent: 45,
            totalSteps: 5,
            currentStepIndex: 2,
            currentStepTitle: "勘察代码",
            currentDetail: "勘察代码",
            remainingSummary: "还差 3 步",
          },
        };
      }
      if (mid === "m_dev_done") return { busy: false, progress: legacyPhaseDone };
      if (mid === "m_dev_err") {
        return {
          busy: false,
          progress: {
            source: "phase",
            status: "error",
            percent: 60,
            totalSteps: 5,
            currentStepIndex: 3,
            currentStepTitle: "编写修改",
            currentDetail: "勘察代码",
          },
        };
      }
      return { busy: false };
    },
    forceFull: true,
  });
  assert.doesNotMatch(snap.text, /45%|60%|100%|已完成全部5步|第\d+\/\d+步|勘察代码|编写修改|汇总交付/);
  assert.match(snap.text, /执行失败/);
});

test("Moderator without explicit planSteps uses lightweight activity progress (no fixed 4-step template) and still supports real update_steps checklists", () => {
  // 1. Running without planSteps -> source="activity", percent=null, empty steps, default & custom detail
  const modDefault = computeMemberProgress({ role: "moderator", busy: true, workLog: [] });
  assert.equal(modDefault.source, "activity");
  assert.equal(modDefault.status, "running");
  assert.equal(modDefault.percent, null);
  assert.deepEqual(modDefault.steps, []);
  assert.equal(modDefault.totalSteps, 0);
  assert.equal(modDefault.currentStepIndex, 0);
  assert.equal(modDefault.completedSteps, 0);
  assert.equal(modDefault.remainingSteps, 0);
  assert.equal(modDefault.remainingAfterCurrent, 0);
  assert.equal(modDefault.currentStepTitle, "");
  assert.equal(modDefault.remainingSummary, "");
  assert.equal(modDefault.currentDetail, "正在思考…");
  assert.equal(formatProgressInlineSummary(modDefault), "正在思考…");
  assert.doesNotMatch(formatProgressInlineSummary(modDefault), /%|第\d+\/\d+步|理解诉求/);

  const modActive = computeMemberProgress({
    role: "moderator",
    busy: true,
    lastActivity: "正在读取 src/ui/app.js",
    workLog: [
      { kind: "tool", toolName: "read_file", target: "src/ui/app.js", state: "done" },
      { kind: "tool", toolName: "grep_search", target: "renderLiveProgressBlockHtml", state: "running" },
    ],
    prevProgress: modDefault,
  });
  assert.equal(modActive.source, "activity");
  assert.equal(modActive.status, "running");
  assert.equal(modActive.percent, null);
  assert.deepEqual(modActive.steps, []);
  assert.equal(modActive.totalSteps, 0);
  assert.equal(modActive.currentDetail, "正在读取 src/ui/app.js");
  assert.equal(formatProgressInlineSummary(modActive), "正在读取 src/ui/app.js");

  // 2. Queued without planSteps -> source="activity", percent=null, empty steps, concise inline summary
  const modQueued = computeMemberProgress({
    role: "moderator",
    busy: false,
    pendingCount: 2,
  });
  assert.equal(modQueued.source, "activity");
  assert.equal(modQueued.status, "queued");
  assert.equal(modQueued.percent, null);
  assert.deepEqual(modQueued.steps, []);
  assert.equal(modQueued.totalSteps, 0);
  assert.equal(modQueued.currentStepTitle, "");
  assert.equal(modQueued.remainingSummary, "");
  assert.equal(modQueued.currentDetail, "排队等待处理（2 条待处理）");
  assert.equal(formatProgressInlineSummary(modQueued), "排队中");

  // 3. Terminal done without planSteps -> source="activity", percent=null, empty steps, empty inline summary
  const modDone = computeMemberProgress({
    role: "moderator",
    busy: false,
    terminalState: "done",
    prevProgress: modActive,
  });
  assert.equal(modDone.source, "activity");
  assert.equal(modDone.status, "done");
  assert.equal(modDone.percent, null);
  assert.deepEqual(modDone.steps, []);
  assert.equal(modDone.totalSteps, 0);
  assert.equal(modDone.currentDetail, "已完成");
  assert.equal(formatProgressInlineSummary(modDone), "");

  // Idle after done preserves lightweight activity snapshot without falling back to fixed phases
  const modIdleAfterDone = computeMemberProgress({
    role: "moderator",
    busy: false,
    pendingCount: 0,
    prevProgress: modDone,
  });
  assert.equal(modIdleAfterDone.source, "activity");
  assert.equal(modIdleAfterDone.status, "done");
  assert.equal(modIdleAfterDone.percent, null);
  assert.deepEqual(modIdleAfterDone.steps, []);

  // Legacy phase prevProgress on moderator is safely downgraded instead of leaking 4-step template
  const modFromLegacyPhase = computeMemberProgress({
    role: "moderator",
    busy: false,
    pendingCount: 0,
    prevProgress: {
      source: "phase",
      status: "done",
      percent: 100,
      totalSteps: 4,
      steps: [{ title: "理解诉求", status: "done" }],
      currentDetail: "已完成",
      updatedAt: 12345,
    },
  });
  assert.equal(modFromLegacyPhase.source, "activity");
  assert.equal(modFromLegacyPhase.percent, null);
  assert.deepEqual(modFromLegacyPhase.steps, []);

  // 4. Terminal aborted & error without planSteps preserve real reason without fixed steps
  const modAborted = computeMemberProgress({
    role: "moderator",
    busy: false,
    terminalState: "aborted",
    detail: "用户手动中止",
    prevProgress: modActive,
  });
  assert.equal(modAborted.source, "activity");
  assert.equal(modAborted.status, "aborted");
  assert.equal(modAborted.percent, null);
  assert.deepEqual(modAborted.steps, []);
  assert.equal(modAborted.currentDetail, "用户手动中止");
  assert.equal(formatProgressInlineSummary(modAborted), "已中止: 用户手动中止");

  const modError = computeMemberProgress({
    role: "moderator",
    busy: false,
    terminalState: "error",
    detail: "上游调用超时",
    prevProgress: modActive,
  });
  assert.equal(modError.source, "activity");
  assert.equal(modError.status, "error");
  assert.equal(modError.percent, null);
  assert.deepEqual(modError.steps, []);
  assert.equal(modError.currentDetail, "上游调用超时");
  assert.equal(formatProgressInlineSummary(modError), "执行失败: 上游调用超时");

  // 5. Moderator WITH explicit planSteps (update_steps) still computes exact dynamic checklist
  const modChecklistRun = computeMemberProgress({
    role: "moderator",
    busy: true,
    lastActivity: "正在统筹并行分工",
    planSteps: [
      { title: "拆解需求边界", status: "done" },
      { title: "分派前后端研发", status: "in_progress" },
      { title: "汇总交付验收", status: "pending" },
    ],
  });
  assert.equal(modChecklistRun.source, "steps");
  assert.equal(modChecklistRun.status, "running");
  assert.equal(modChecklistRun.percent, 48);
  assert.equal(modChecklistRun.totalSteps, 3);
  assert.equal(modChecklistRun.currentStepIndex, 2);
  assert.equal(modChecklistRun.currentStepTitle, "分派前后端研发");
  assert.equal(modChecklistRun.remainingSummary, "还差 1 步：汇总交付验收");
  assert.equal(formatProgressInlineSummary(modChecklistRun), "48% · 第2/3步: 分派前后端研发, 还差1步");

  const modChecklistDone = computeMemberProgress({
    role: "moderator",
    busy: false,
    terminalState: "done",
    planSteps: modChecklistRun.steps,
  });
  assert.equal(modChecklistDone.source, "steps");
  assert.equal(modChecklistDone.status, "done");
  assert.equal(modChecklistDone.percent, 100);
  assert.equal(modChecklistDone.totalSteps, 3);
  assert.equal(modChecklistDone.steps.every((s) => s.status === "done"), true);
  assert.equal(formatProgressInlineSummary(modChecklistDone), "100% · 已完成全部3步");
});

test("MR author_gateway status mapping + idle & queued states follow contract", () => {
  const mrQueued = computeMemberProgress({
    role: "mr_review",
    engine: "mr_gateway",
    memberStatus: "queued",
    mr: {},
  });
  assert.equal(mrQueued.source, "mr");
  assert.equal(mrQueued.totalSteps, 5);
  assert.equal(mrQueued.currentStepTitle, "通知评审");

  const mrReviewing = computeMemberProgress({
    role: "mr_review",
    engine: "mr_gateway",
    memberStatus: "reviewing",
    mr: { currentReviewer: { name: "Reviewer-A·Agent" }, round: 0 },
  });
  assert.equal(mrReviewing.currentStepTitle, "评审中");
  assert.equal(mrReviewing.currentStepIndex, 2);

  const mrFixing = computeMemberProgress({
    role: "mr_review",
    engine: "mr_gateway",
    memberStatus: "reviewing",
    pairedDevBusy: true,
    mr: { currentReviewer: { name: "Reviewer-A·Agent" }, round: 1 },
  });
  assert.equal(mrFixing.currentStepTitle, "处理意见");
  assert.equal(mrFixing.currentStepIndex, 3);

  const mrApproved = computeMemberProgress({
    role: "mr_review",
    engine: "mr_gateway",
    memberStatus: "reviewing",
    mr: { checkpointsSummary: { allPass: true, approvedUsers: ["Reviewer-A"] } },
  });
  assert.equal(mrApproved.currentStepTitle, "已核准");
  assert.equal(mrApproved.remainingAfterCurrent, 1);

  const mrMerged = computeMemberProgress({
    role: "mr_review",
    engine: "mr_gateway",
    memberStatus: "merged",
    mr: { targetBranch: "master" },
  });
  assert.equal(mrMerged.status, "done");
  assert.equal(mrMerged.percent, 100);
  assert.equal(mrMerged.remainingSummary, "已完成全部 5 步");

  // Idle fresh member
  const idle = computeMemberProgress({ role: "dev", busy: false, pendingCount: 0 });
  assert.equal(idle.source, "idle");
  assert.equal(idle.status, "idle");
  assert.equal(idle.percent, 0);
  assert.equal(idle.currentStepIndex, 0);
  assert.deepEqual(idle.steps, []);

  // Queued member without planSteps uses activity mode
  const queued = computeMemberProgress({ role: "qa", busy: false, pendingCount: 2 });
  assert.equal(queued.source, "activity");
  assert.equal(queued.status, "queued");
  assert.equal(queued.percent, null);
  assert.equal(queued.currentStepIndex, 0);
  assert.deepEqual(queued.steps, []);
  assert.match(queued.currentDetail, /2 条/);
});

test("agy-pool extracts update_steps / todo_write / update_plan and streams planSteps via AgyStreamSession", async (t) => {
  assert.equal(isPlanStepsToolName("update_steps"), true);
  assert.equal(isPlanStepsToolName("default_api:update_steps"), true);
  assert.equal(isPlanStepsToolName("todo_write"), true);
  assert.equal(isPlanStepsToolName("update_plan"), true);
  assert.equal(isPlanStepsToolName("read_file"), false);

  const fromUpdateSteps = extractPlanStepsFromTool("update_steps", {
    steps: [
      { title: "分析需求", status: "done" },
      { title: "编写代码", status: "in_progress" },
      { title: "跑单测", status: "pending" },
    ],
  });
  assert.deepEqual(fromUpdateSteps, [
    { title: "分析需求", status: "done" },
    { title: "编写代码", status: "active" },
    { title: "跑单测", status: "pending" },
  ]);

  const fromTodoWrite = extractPlanStepsFromTool("todo_write", {
    todos: JSON.stringify([
      { content: "排查日志", status: "completed" },
      { content: "修复边界", status: "in-progress" },
    ]),
  });
  assert.deepEqual(fromTodoWrite, [
    { title: "排查日志", status: "done" },
    { title: "修复边界", status: "active" },
  ]);

  assert.deepEqual(normalizePlanSteps("not-json"), []);

  // Real AgyStreamSession spawning a tiny mock node script emitting stream-json events
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = path.join(tmpDir, "mock-agy.mjs");
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import readline from "node:readline";
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv_stream_1" }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 1,
      step_type: "tool",
      state: "DONE",
      tool_name: "update_steps",
      tool_info: {
        name: "update_steps",
        parameters: {
          steps: [
            { title: "读取代码", status: "done" },
            { title: "修改逻辑", status: "in_progress" },
            { title: "执行单测", status: "pending" },
          ],
        },
        output: "OK",
      },
    },
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "conv_stream_1",
      status: "SUCCESS",
      response: "全部完成",
    },
  }) + "\\n");
});
`,
    "utf8",
  );

  const session = new AgyStreamSession({
    agyBin: process.execPath,
    args: [mockBin],
    cwd: tmpDir,
    initTimeoutMs: 5000,
  });
  t.after(() => session.close({ immediate: true }));

  const progressEvents = [];
  const res = await session.sendTurn("测试步骤流", 5000, {
    onProgress: (p) => progressEvents.push(p),
  });

  assert.equal(res.response, "全部完成");
  assert.ok(progressEvents.length >= 1);
  assert.deepEqual(progressEvents[0].planSteps, [
    { title: "读取代码", status: "done" },
    { title: "修改逻辑", status: "active" },
    { title: "执行单测", status: "pending" },
  ]);
  assert.deepEqual(res.planSteps, [
    { title: "读取代码", status: "done" },
    { title: "修改逻辑", status: "active" },
    { title: "执行单测", status: "pending" },
  ]);
});

test("CollabChatManager broadcasts live progress, handles done/error/abort/reset, injects update_steps guidance & moderator snapshot progress", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const capturedPrompts = [];
  const emittedEvents = [];
  let releaseDevTurn = null;
  let releaseAbortTurn = null;

  const sessionFactory = (opts) => {
    let alive = true;
    let abortedReject = null;
    return {
      get alive() {
        return alive;
      },
      conversationId: `conv_${opts.role}`,
      async sendTurn(prompt, _timeout, { onProgress } = {}) {
        capturedPrompts.push({ role: opts.role, prompt });
        const triggerSection = prompt.split("=== 来自「").pop() || prompt;
        if (opts.role === "dev" && triggerSection.includes("触发精确步骤")) {
          onProgress?.({
            summary: "更新步骤清单",
            workLog: [{ kind: "tool", toolName: "update_steps", state: "done" }],
            planSteps: [
              { title: "阅读文件", status: "done" },
              { title: "编写核心代码", status: "in_progress" },
              { title: "跑完单测", status: "pending" },
            ],
          });
          await new Promise((resolve) => {
            releaseDevTurn = resolve;
          });
          return {
            conversation_id: "conv_dev",
            response: "精确步骤任务已完成",
            workLog: [{ kind: "tool", toolName: "edit_file", target: "src/a.mjs", state: "done" }],
            planSteps: [
              { title: "阅读文件", status: "done" },
              { title: "编写核心代码", status: "done" },
              { title: "跑完单测", status: "done" },
            ],
          };
        }
        if (opts.role === "dev" && triggerSection.includes("触发失败")) {
          onProgress?.({
            summary: "执行 edit_file",
            workLog: [
              { kind: "tool", toolName: "read_file", target: "src/a.mjs", state: "done" },
              { kind: "tool", toolName: "edit_file", target: "src/a.mjs", state: "done" },
            ],
          });
          const err = new Error("模拟编译失败");
          err.nonRetryable = true;
          err.workLog = [
            { kind: "tool", toolName: "read_file", target: "src/a.mjs", state: "done" },
            { kind: "tool", toolName: "edit_file", target: "src/a.mjs", state: "done" },
          ];
          throw err;
        }
        if (opts.role === "dev" && triggerSection.includes("触发中止")) {
          onProgress?.({
            summary: "更新步骤",
            workLog: [],
            planSteps: [
              { title: "定位问题", status: "done" },
              { title: "实施修复", status: "in_progress" },
              { title: "验证回归", status: "pending" },
            ],
          });
          return await new Promise((_resolve, reject) => {
            abortedReject = reject;
            releaseAbortTurn?.();
          });
        }
        if (opts.role === "dev" && triggerSection.includes("触发活动节流")) {
          onProgress?.({
            summary: "正在分析文件",
            workLog: [{ kind: "tool", toolName: "read_file", target: "src/a.mjs", state: "done" }],
          });
          await new Promise((r) => setTimeout(r, 170));
          onProgress?.({
            summary: "正在分析文件",
            workLog: [{ kind: "tool", toolName: "read_file", target: "src/a.mjs", state: "done" }],
          });
          await new Promise((r) => setTimeout(r, 170));
          onProgress?.({
            summary: "正在修改文件",
            workLog: [{ kind: "tool", toolName: "read_file", target: "src/a.mjs", state: "done" }],
          });
          // Immediate switch from activity -> real planSteps (<150ms) must emit without waiting for throttle
          onProgress?.({
            summary: "切换到真实步骤",
            workLog: [{ kind: "tool", toolName: "update_steps", state: "done" }],
            planSteps: [
              { title: "分析完成", status: "done" },
              { title: "实施修改", status: "in_progress" },
            ],
          });
          return {
            conversation_id: "conv_dev",
            response: "活动任务已完成",
            workLog: [{ kind: "tool", toolName: "read_file", target: "src/a.mjs", state: "done" }],
            planSteps: [
              { title: "分析完成", status: "done" },
              { title: "实施修改", status: "done" },
            ],
          };
        }
        return { conversation_id: `conv_${opts.role}`, response: `${opts.role} 已收到`, workLog: [] };
      },
      async abortTurn(reason) {
        alive = false;
        if (abortedReject) {
          const err = new Error(reason || "手动中止");
          err.code = "TURN_ABORTED";
          err.aborted = true;
          abortedReject(err);
          abortedReject = null;
        }
      },
      close() {
        alive = false;
      },
      async closeAndWait() {
        alive = false;
      },
    };
  };

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    logger: makeSilentLogger(),
  });
  t.after(async () => {
    await mgr.stop();
  });

  mgr.onEvent((ev) => emittedEvents.push(ev));

  const chat = mgr.createChat({ title: "进度引擎联调", initialRoles: ["dev", "qa"] });
  const modMember = chat.members.find((m) => m.role === "moderator");
  const devMember = chat.members.find((m) => m.role === "dev");
  const qaMember = chat.members.find((m) => m.role === "qa");

  // 1. Fresh members always have idle progress with percent=0
  assert.equal(devMember.runtime.progress.status, "idle");
  assert.equal(devMember.runtime.progress.percent, 0);
  assert.equal(devMember.runtime.progress.currentStepIndex, 0);

  // 2. Start exact-steps dev turn and verify live running progress + SSE emission
  const turnPromise = mgr.sendOwnerMessage(chat.id, "@研发 触发精确步骤");
  await waitFor(() => Boolean(releaseDevTurn));

  const liveChat = mgr.getChat(chat.id);
  const liveDev = liveChat.members.find((m) => m.id === devMember.id);
  assert.equal(liveDev.runtime.progress.source, "steps");
  assert.equal(liveDev.runtime.progress.status, "running");
  assert.equal(liveDev.runtime.progress.percent, 48); // (1 + 0.45) / 3 = 48.33 -> 48
  assert.equal(liveDev.runtime.progress.currentStepIndex, 2);
  assert.equal(liveDev.runtime.progress.currentStepTitle, "编写核心代码");
  assert.equal(liveDev.runtime.progress.remainingSummary, "还差 1 步：跑完单测");

  // Verify SSE live progress event emitted (lightweight member_progress or full chat_updated)
  assert.ok(
    emittedEvents.some(
      (e) =>
        (e.type === "member_progress" &&
          e.memberId === devMember.id &&
          e.progress?.source === "steps" &&
          e.progress?.percent === 48) ||
        (e.type === "chat_updated" &&
          e.chat?.members?.some(
            (m) => m.id === devMember.id && m.runtime?.progress?.source === "steps" && m.runtime?.progress?.percent === 48,
          )),
    ),
  );

  // 3. While dev is running at 48%, send message to moderator and verify moderator's `[当前群成员]` snapshot includes dev progress
  //    and moderator itself does NOT generate a hardcoded 4-step phase template!
  await mgr.sendOwnerMessage(chat.id, "@主管理 汇报一下研发进度");
  const modPrompt = capturedPrompts.find((p) => p.role === "moderator")?.prompt || "";
  assert.match(modPrompt, /进度=48% · 第2\/3步: 编写核心代码, 还差1步/);
  assert.doesNotMatch(modPrompt, /理解诉求|方案勘察|统筹调度|汇总回复|第1\/4步/);
  const doneMod = mgr.getChat(chat.id).members.find((m) => m.id === modMember.id);
  assert.equal(doneMod.runtime.progress.source, "activity");
  assert.equal(doneMod.runtime.progress.status, "done");
  assert.equal(doneMod.runtime.progress.percent, null);
  assert.deepEqual(doneMod.runtime.progress.steps, []);

  // Verify dev system prompt includes update_steps light guidance
  const devPrompt = capturedPrompts.find((p) => p.role === "dev")?.prompt || "";
  assert.match(devPrompt, /update_steps/);

  // 4. Complete dev turn -> retains done=100% progress
  releaseDevTurn();
  await turnPromise;
  const doneDev = mgr.getChat(chat.id).members.find((m) => m.id === devMember.id);
  assert.equal(doneDev.runtime.progress.status, "done");
  assert.equal(doneDev.runtime.progress.percent, 100);
  assert.equal(doneDev.runtime.progress.remainingSummary, "已完成全部 3 步");
  assert.equal(doneDev.runtime.progress.steps.every((s) => s.status === "done"), true);

  // 5. Trigger QA turn to confirm QA system prompt has update_steps hint
  await mgr.sendOwnerMessage(chat.id, "@测试 检查一下");
  const qaPrompt = capturedPrompts.find((p) => p.role === "qa")?.prompt || "";
  assert.match(qaPrompt, /update_steps/);

  // 6. Trigger dev error without planSteps -> activity mode error with real detail and no fake steps
  await mgr.sendOwnerMessage(chat.id, "@研发 触发失败").catch(() => {});
  const errDev = mgr.getChat(chat.id).members.find((m) => m.id === devMember.id);
  assert.equal(errDev.runtime.progress.source, "activity");
  assert.equal(errDev.runtime.progress.status, "error");
  assert.equal(errDev.runtime.progress.percent, null);
  assert.deepEqual(errDev.runtime.progress.steps, []);
  assert.equal(errDev.runtime.progress.currentDetail, "模拟编译失败");

  // 6b. Legacy source='phase' progress stored on rt is sanitized on getChat and _emitMemberProgressDelta
  const devRt = mgr._getRuntime(chat.id, devMember.id);
  devRt.progress = {
    source: "phase",
    status: "done",
    percent: 100,
    totalSteps: 5,
    currentStepIndex: 5,
    currentStepTitle: "汇总交付",
    currentDetail: "已完成",
    steps: [{ title: "准备上下文", status: "done" }],
    updatedAt: 999,
  };
  const sanitizedDev = mgr.getChat(chat.id).members.find((m) => m.id === devMember.id);
  assert.equal(sanitizedDev.runtime.progress.source, "activity");
  assert.equal(sanitizedDev.runtime.progress.percent, null);
  assert.deepEqual(sanitizedDev.runtime.progress.steps, []);
  emittedEvents.length = 0;
  const rawChat = mgr._getRawChat(chat.id);
  mgr._emitMemberProgressDelta(rawChat, rawChat.members.find((m) => m.id === devMember.id));
  const deltaEv = emittedEvents.find((e) => e.type === "member_progress" && e.memberId === devMember.id);
  assert.equal(deltaEv?.progress?.source, "activity");
  assert.equal(deltaEv?.progress?.percent, null);
  assert.deepEqual(deltaEv?.progress?.steps, []);

  // Legacy running phase snapshot when actually idle downgrades cleanly to idle
  devRt.progress = {
    source: "phase",
    status: "running",
    percent: 45,
    totalSteps: 5,
    currentStepIndex: 2,
    currentStepTitle: "勘察代码",
    steps: [{ title: "准备上下文", status: "done" }],
    updatedAt: 1000,
  };
  const idleSanitized = mgr.getChat(chat.id).members.find((m) => m.id === devMember.id);
  assert.equal(idleSanitized.runtime.progress.source, "idle");
  assert.equal(idleSanitized.runtime.progress.status, "idle");
  assert.deepEqual(idleSanitized.runtime.progress.steps, []);

  // 7. Trigger dev abort -> keeps status='aborted' and active step marked failed
  const abortReady = new Promise((resolve) => {
    releaseAbortTurn = resolve;
  });
  const abortTurnPromise = mgr.sendOwnerMessage(chat.id, "@研发 触发中止");
  await abortReady;
  await mgr.abortMemberTurn(chat.id, devMember.id, "手动停止研发");
  await abortTurnPromise;
  const abortedDev = mgr.getChat(chat.id).members.find((m) => m.id === devMember.id);
  assert.equal(abortedDev.runtime.progress.status, "aborted");
  assert.equal(abortedDev.runtime.progress.currentStepTitle, "实施修复");
  assert.equal(abortedDev.runtime.progress.steps[1].status, "failed");

  // 8. Reset member context returns progress cleanly to idle (percent=0)
  await mgr.resetMemberContext(chat.id, devMember.id);
  const resetDev = mgr.getChat(chat.id).members.find((m) => m.id === devMember.id);
  assert.equal(resetDev.runtime.progress.status, "idle");
  assert.equal(resetDev.runtime.progress.percent, 0);
  assert.equal(resetDev.runtime.progress.currentStepIndex, 0);

  // 9. Activity-mode SSE emits on detail change at >=150ms, suppresses identical repeat jitter within <400ms,
  //    and immediately emits when transitioning from activity -> real planSteps (<150ms)
  emittedEvents.length = 0;
  await mgr.sendOwnerMessage(chat.id, "@研发 触发活动节流");
  const actEvents = emittedEvents.filter(
    (e) => e.type === "member_progress" && e.memberId === devMember.id && e.busy === true && e.progress?.source === "activity",
  );
  assert.deepEqual(
    actEvents.map((e) => e.progress.currentDetail),
    ["正在分析文件", "正在修改文件"],
  );
  assert.ok(actEvents.every((e) => e.progress.percent === null && e.progress.steps.length === 0));
  const stepSwitchEv = emittedEvents.find(
    (e) => e.type === "member_progress" && e.memberId === devMember.id && e.busy === true && e.progress?.source === "steps",
  );
  assert.ok(stepSwitchEv, "switching from activity to planSteps must emit immediately");
  assert.equal(stepSwitchEv.progress.currentStepTitle, "实施修改");

  // 10. Upstream ContextDelta snapshot in CollabChatManager sanitizes legacy phase rt.progress & startup text drops template words
  devRt.progress = {
    source: "phase",
    status: "running",
    percent: 45,
    totalSteps: 5,
    currentStepIndex: 2,
    currentStepTitle: "勘察代码",
    currentDetail: "勘察代码",
  };
  await mgr.sendOwnerMessage(chat.id, "@主管理 再核对一次");
  const modFollowupPrompt = capturedPrompts.filter((p) => p.role === "moderator").at(-1)?.prompt || "";
  assert.doesNotMatch(modFollowupPrompt, /45%|第2\/5步|勘察代码|准备上下文/);

  // Sanity check moderator & qa references are defined
  assert.ok(modMember && qaMember);
});

test("incremental classifyWorkLogActivity matches full-scan parity across appends, tail mutations, and parallel tool transitions", () => {
  const wl = [];
  const e0 = { id: "w0", kind: "tool", toolName: "read_file", target: "src/a.mjs", state: "done" };
  wl.push(e0);
  let res = classifyWorkLogActivity(wl, "读取代码");
  assert.equal(res.counts.read, 1);
  assert.equal(res.counts.tools, 1);
  assert.equal(res.lastToolRunning, false);

  // Append running tool
  const e1 = { id: "w1", kind: "tool", toolName: "edit_file", target: "src/a.mjs", state: "running" };
  wl.push(e1);
  res = classifyWorkLogActivity(wl, "修改代码");
  assert.equal(res.counts.edit, 1);
  assert.equal(res.lastEditIdx, 1);
  assert.equal(res.lastToolRunning, true);

  // Append a parallel 2nd tool while e1 is still running, then transition e1 to error (earlier prefix mutation!)
  const e2 = { id: "w2", kind: "tool", toolName: "run_command", rawCommand: "npm test", state: "done", exitCode: 0 };
  wl.push(e2);
  res = classifyWorkLogActivity(wl, "执行测试");
  assert.equal(res.counts.verify, 1);
  assert.equal(res.counts.errors, 0);
  assert.equal(res.lastToolRunning, false);

  // Mutate earlier running entry e1 -> error
  e1.state = "error";
  res = classifyWorkLogActivity(wl, "排查错误");
  assert.equal(res.counts.errors, 1, "earlier running entry transitioning to error must invalidate incremental prefix cleanly");
  assert.equal(res.counts.edit, 1);
  assert.equal(res.counts.verify, 1);

  // Mutate tail entry e2 -> exitCode 1
  e2.exitCode = 1;
  res = classifyWorkLogActivity(wl, "测试失败");
  assert.equal(res.counts.errors, 2);
});

test("classifyWorkLogActivity handles trimmed workLog where len === prev prefixLen without double-counting", () => {
  const a = { id: "t0", kind: "tool", toolName: "read_file", target: "src/a.mjs", state: "done" };
  const b = { id: "t1", kind: "tool", toolName: "edit_file", target: "src/a.mjs", state: "done" };
  const c = { id: "t2", kind: "tool", toolName: "run_command", rawCommand: "npm test", state: "done", exitCode: 0 };
  const d = { id: "t3", kind: "tool", toolName: "run_command", rawCommand: "echo deploy-ok", state: "done", exitCode: 0 };

  // Call 1: len=3 -> caches prefixLen=2 on `a`
  const r1 = classifyWorkLogActivity([a, b, c]);
  assert.equal(r1.counts.total, 3);
  assert.equal(r1.counts.read, 1);
  assert.equal(r1.counts.edit, 1);
  assert.equal(r1.counts.verify, 1);

  // Call 2: trimmed to len=2 (equals previous prefixLen=2)
  const r2 = classifyWorkLogActivity([a, b]);
  assert.equal(r2.counts.total, 2);
  assert.equal(r2.counts.read, 1);
  assert.equal(r2.counts.edit, 1);
  assert.equal(r2.counts.verify, 0);

  // Call 3: re-append different tail `d` -> must NOT double-count `b`
  const r3 = classifyWorkLogActivity([a, b, d]);
  assert.equal(r3.counts.total, 3);
  assert.equal(r3.counts.read, 1);
  assert.equal(r3.counts.edit, 1);
  assert.equal(r3.counts.exec, 1);

  // Call 4: trim back to [a, b] and mutate `b` -> must NOT double-count `b`
  classifyWorkLogActivity([a, b]);
  b.state = "error";
  const r4 = classifyWorkLogActivity([a, b]);
  assert.equal(r4.counts.total, 2);
  assert.equal(r4.counts.read, 1);
  assert.equal(r4.counts.edit, 1);
  assert.equal(r4.counts.errors, 1);

  // Call 5: trim down to [a]
  const r5 = classifyWorkLogActivity([a]);
  assert.equal(r5.counts.total, 1);
  assert.equal(r5.counts.read, 1);
});
