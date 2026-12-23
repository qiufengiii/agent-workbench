import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CollabChatManager, extractGroupActionsFromText } from "../src/collab-chat-manager.mjs";
import { inspectTurnCompletion } from "../src/turn-completion-guard.mjs";
import {
  doOwnedPathsOverlap,
  findBusyOwnedPathsOwner,
  isOwnedPathOverlapping,
  normalizeOwnedPathForCompare,
} from "../src/collab/allocate-roles-helper.mjs";

function makeTempDir(prefix = "wb-alloc-fix-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 10 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

function makeFakeSessionFactory(handler) {
  return ({ role, chatId, memberId }) => ({
    alive: true,
    conversationId: `conv-${memberId}`,
    async sendTurn(prompt) {
      return handler({ role, chatId, memberId, prompt });
    },
    async abortTurn() {},
    close() {},
    async closeAndWait() {},
  });
}

function makeQuietLogger() {
  return { log() {}, warn() {}, error() {} };
}

test("ownedPaths normalization and segment-boundary-safe overlap", () => {
  assert.equal(normalizeOwnedPathForCompare("./src/a/"), "src/a");
  assert.equal(normalizeOwnedPathForCompare(".//src//a///"), "src/a");
  assert.equal(normalizeOwnedPathForCompare("src\\a\\foo.js"), "src/a/foo.js");
  assert.equal(normalizeOwnedPathForCompare("/"), "/");
  assert.equal(normalizeOwnedPathForCompare(""), "");

  assert.equal(isOwnedPathOverlapping("src/a", "src/a/foo.js"), true);
  assert.equal(isOwnedPathOverlapping("./src/a/", "src/a/sub/bar.mjs"), true);
  assert.equal(isOwnedPathOverlapping("src/a", "src/app"), false);
  assert.equal(isOwnedPathOverlapping("src/a", "src/a.mjs"), false);
  assert.equal(isOwnedPathOverlapping("/repo/src/a", "/repo/src/a/x.js"), true);
  assert.equal(isOwnedPathOverlapping("/repo/src/a", "/repo/src/app/x.js"), false);
  assert.equal(doOwnedPathsOverlap(["./src/ui/"], ["src/ui/app.js", "src/other.js"]), true);
  assert.equal(doOwnedPathsOverlap(["src/a"], ["src/app", "src/ab/c.js"]), false);
});

test("(a) duplicate identical group-actions blocks (msg_1798015358910_108) extract and execute only 1 batch with zero misalignment", async () => {
  const dir = makeTempDir();
  const dispatchedWorkers = [
    { role: "dev", label: "vfx_engine", specialty: "特效引擎", ownedPaths: ["src/vfx"], task: "TASK_VFX" },
    { role: "dev", label: "models", specialty: "模型层", ownedPaths: ["src/models"], task: "TASK_MODELS" },
    { role: "dev", label: "gameplay", specialty: "玩法逻辑", ownedPaths: ["src/gameplay"], task: "TASK_GAMEPLAY" },
    { role: "dev", label: "assets", specialty: "资源管线", ownedPaths: ["src/assets"], task: "TASK_ASSETS" },
  ];
  const blockJson = JSON.stringify([
    {
      type: "allocate_roles",
      planTitle: "四路并行修复",
      notifyOnAllDone: true,
      workers: dispatchedWorkers,
    },
  ]);
  const doubleBlockReply = [
    "已拆解四路任务，开始并行派发。",
    "```group-actions",
    blockJson,
    "```",
    "等等我重新确认一下，直接完整重发一次。",
    "```group-actions",
    blockJson,
    "```",
  ].join("\n");

  // Extraction layer check
  const parsed = extractGroupActionsFromText(doubleBlockReply);
  assert.equal(parsed.parseErrors.length, 0);
  assert.equal(parsed.actions.length, 1);
  assert.equal(parsed.actions[0].type, "allocate_roles");

  // End-to-end execution check with member order [models, assets, vfx_engine, gameplay]
  const receivedByLabel = new Map();
  let modCalls = 0;
  let mgr;
  mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(async ({ role, chatId, memberId, prompt }) => {
      if (role === "moderator") {
        modCalls += 1;
        if (modCalls === 1) return { conversation_id: `conv-${memberId}`, response: doubleBlockReply, workLog: [] };
        return { conversation_id: `conv-${memberId}`, response: "汇总收到", workLog: [] };
      }
      const label = mgr.getRawChat(chatId)?.members?.find((m) => m.id === memberId)?.label || memberId;
      const taskBody = prompt.split("【你的具体任务】").pop() || prompt;
      const list = receivedByLabel.get(label) || [];
      list.push(taskBody.trim());
      receivedByLabel.set(label, list);
      return { conversation_id: `conv-${memberId}`, response: `done:${label}`, workLog: [] };
    }),
    logger: makeQuietLogger(),
  });

  try {
    const chat = mgr.createChat({ title: "双块复现", defaultCwd: dir, scaling: { maxDev: 4 } });
    for (const [label, spec, p] of [
      ["models", "模型层", "src/models"],
      ["assets", "资源管线", "src/assets"],
      ["vfx_engine", "特效引擎", "src/vfx"],
      ["gameplay", "玩法逻辑", "src/gameplay"],
    ]) {
      await mgr.inviteMember(chat.id, { role: "dev", label, specialty: spec, ownedPaths: [p] }, { invitedBy: "我" });
    }

    await mgr.sendOwnerMessage(chat.id, "开始四路修复");
    await waitFor(() => modCalls === 2);

    const after = mgr.getChat(chat.id);
    const modMsg = after.timeline.find((e) => e.sender?.role === "moderator");
    const allocActions = modMsg.actions.filter((a) => a.type === "allocate_roles");
    assert.equal(allocActions.length, 1);
    assert.equal(allocActions[0].ok, true);
    assert.deepEqual(
      allocActions[0].allocations.map((a) => a.mode),
      ["reused", "reused", "reused", "reused"],
    );
    assert.deepEqual(receivedByLabel.get("vfx_engine"), ["TASK_VFX"]);
    assert.deepEqual(receivedByLabel.get("models"), ["TASK_MODELS"]);
    assert.deepEqual(receivedByLabel.get("gameplay"), ["TASK_GAMEPLAY"]);
    assert.deepEqual(receivedByLabel.get("assets"), ["TASK_ASSETS"]);
    assert.equal(after.timeline.filter((e) => e.meta?.eventType === "dispatch_batch_done").length, 1);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("(b) dual-block self-correction keeps last valid allocate_roles and preserves register_resource", () => {
  const reply = [
    "先给个草稿。",
    "```group-actions",
    JSON.stringify([
      {
        type: "allocate_roles",
        planTitle: "草稿计划",
        workers: [{ role: "dev", label: "dev_a", ownedPaths: ["src/draft"], task: "DRAFT_TASK" }],
      },
      { type: "register_resource", kind: "file", label: "设计稿", path: "docs/design.md" },
    ]),
    "```",
    "修正版如下。",
    "```group-actions",
    JSON.stringify([
      {
        type: "allocate_roles",
        planTitle: "最终计划",
        workers: [{ role: "dev", label: "dev_a", ownedPaths: ["src/final"], task: "FINAL_TASK" }],
      },
      { type: "update_role", target: "dev_b", specialty: "联调" },
    ]),
    "```",
  ].join("\n");

  const { actions, parseErrors } = extractGroupActionsFromText(reply);
  assert.equal(parseErrors.length, 0);
  assert.equal(actions.length, 3);
  assert.equal(actions[0].type, "register_resource");
  assert.equal(actions[0].label, "设计稿");
  assert.equal(actions[1].type, "allocate_roles");
  assert.equal(actions[1].planTitle, "最终计划");
  assert.equal(actions[1].workers[0].task, "FINAL_TASK");
  assert.equal(actions[2].type, "update_role");

  // An empty malformed trailing draft must not wipe out a valid earlier allocate_roles block
  const trailingEmpty = [
    "```group-actions",
    JSON.stringify([{ type: "allocate_roles", planTitle: "有效计划", workers: [{ role: "dev", task: "REAL_TASK" }] }]),
    "```",
    "```group-actions",
    JSON.stringify([{ type: "allocate_roles", planTitle: "空草稿", workers: [] }]),
    "```",
  ].join("\n");
  const keepValid = extractGroupActionsFromText(trailingEmpty);
  assert.equal(keepValid.actions.length, 1);
  assert.equal(keepValid.actions[0].planTitle, "有效计划");
});

test("(c) same-array dedup and execution-layer idempotency block duplicate batches without Stage-2 retry", async () => {
  // Same-array dedup by fingerprint, explicit planTitle, explicit label, and ownedPaths
  const sameArray = extractGroupActionsFromText(
    [
      "```group-actions",
      JSON.stringify([
        { type: "allocate_roles", planTitle: "同标题", workers: [{ role: "dev", task: "OLD_TITLE" }] },
        { type: "allocate_roles", planTitle: " 同标题 ", workers: [{ role: "dev", task: "NEW_TITLE" }] },
        { type: "allocate_roles", planTitle: "L1", workers: [{ role: "dev", label: "dev_x", task: "OLD_LABEL" }] },
        { type: "allocate_roles", planTitle: "L2", workers: [{ role: "dev", label: "DEV_X", task: "NEW_LABEL" }] },
        { type: "allocate_roles", planTitle: "P1", workers: [{ role: "dev", ownedPaths: ["./src/a/"], task: "OLD_PATH" }] },
        { type: "allocate_roles", planTitle: "P2", workers: [{ role: "dev", ownedPaths: ["src/a/sub.js"], task: "NEW_PATH" }] },
        { type: "allocate_roles", workers: [{ role: "dev", ownedPaths: ["src/unique1"], task: "SAME_FP" }] },
        { type: "allocate_roles", workers: [{ role: "dev", ownedPaths: ["./src/unique1"], task: "SAME_FP" }] },
        { type: "allocate_roles", workers: [{ role: "dev", ownedPaths: ["src/unique2"], task: "DISTINCT_TASK" }] },
      ]),
      "```",
    ].join("\n"),
  );
  assert.equal(sameArray.parseErrors.length, 0);
  const keptTasks = sameArray.actions.map((a) => a.workers[0].task);
  assert.deepEqual(keptTasks, ["NEW_TITLE", "NEW_LABEL", "NEW_PATH", "SAME_FP", "DISTINCT_TASK"]);

  // Execution-layer idempotency: direct double call with same turnCtx and with same sourceEntry
  const dir = makeTempDir();
  const receivedTurns = [];
  const holdResolves = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(async ({ memberId, label, prompt }) => {
      receivedTurns.push({ memberId, label, prompt });
      await new Promise((r) => holdResolves.push(r));
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    }),
    logger: makeQuietLogger(),
  });

  try {
    const chat = mgr.createChat({ title: "执行层幂等", defaultCwd: dir, scaling: { maxDev: 4 } });
    const rawChat = mgr.getRawChat(chat.id);
    const mod = rawChat.members.find((m) => m.role === "moderator");
    await mgr.inviteMember(
      chat.id,
      { role: "dev", label: "dev_alpha", specialty: "核心", ownedPaths: ["src/core"] },
      { invitedBy: "我" },
    );
    const devAlpha = rawChat.members.find((m) => m.label === "dev_alpha");

    const turnCtx = { handoffTargets: new Set(), allocatedBatches: [], askedUserQuestion: false };
    const firstAction = {
      type: "allocate_roles",
      planTitle: "核心改造",
      reason: "首批派发",
      notifyOnAllDone: false,
      workers: [{ role: "dev", label: "dev_alpha", specialty: "新专长", ownedPaths: ["src/core/v2"], task: "FIRST" }],
    };

    const res1 = await mgr._executeGroupAction(rawChat, mod, firstAction, { id: "msg_exec_1" }, turnCtx);
    assert.equal(res1.ok, true);
    assert.ok(res1.batchId);
    const firstBatchSnapshot = rawChat.activeDispatch;
    await waitFor(() => receivedTurns.length === 1);

    // 1. Exact duplicate in same turnCtx (different sourceEntry simulates Stage-2 retry)
    const res2 = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        ...firstAction,
        planTitle: "核心改造·重试",
        workers: [{ role: "dev", label: "dev_alpha", specialty: "覆写专长", ownedPaths: ["src/hijack"], task: "SECOND" }],
      },
      { id: "msg_exec_2" },
      turnCtx,
    );
    assert.equal(res2.ok, false);
    assert.equal(res2.deduplicated, true);
    assert.equal(res2.batchId, res1.batchId);
    assert.equal(res2.label, "同轮重复 allocate_roles 已忽略");
    assert.deepEqual(res2.allocations, []);
    assert.equal(rawChat.activeDispatch, firstBatchSnapshot, "must not overwrite activeDispatch");
    assert.equal(rawChat.members.filter((m) => m.role === "dev").length, 1, "must not spawn duplicate member");
    assert.equal(devAlpha.specialty, "新专长", "must not overwrite specialty on dedup");
    assert.deepEqual(devAlpha.ownedPaths, ["src/core/v2"], "must not overwrite ownedPaths on dedup");
    assert.equal(devAlpha.currentTask, "FIRST", "must not overwrite currentTask on dedup");
    assert.equal(receivedTurns.length, 1, "must not enqueue second turn");

    // 2. Duplicate via same sourceEntry with no turnCtx
    const res3 = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        type: "allocate_roles",
        planTitle: "核心改造",
        workers: [{ role: "dev", ownedPaths: ["src/core/v2/sub.js"], task: "THIRD" }],
      },
      { id: "msg_exec_1" },
      null,
    );
    assert.equal(res3.ok, false);
    assert.equal(res3.deduplicated, true);
    assert.equal(res3.batchId, res1.batchId);

    // 3. inspectTurnCompletion must NOT trigger Stage-2 retry on deduplicated: true
    const guardCheck = inspectTurnCompletion({
      member: mod,
      parsedActions: [firstAction, firstAction],
      actionResults: [res1, res2],
      parseErrors: [],
      chatMembers: rawChat.members,
      busyMemberIds: new Set([devAlpha.id]),
      cleanText: "已派发",
      rawResponse: "已派发",
    });
    assert.equal(guardCheck.ok, true);
    assert.equal(guardCheck.retryable, false);
    assert.deepEqual(guardCheck.issues, []);

    // 4. Different planTitle + different label + different ownedPaths + no memberId overlap succeeds
    const res4 = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        type: "allocate_roles",
        planTitle: "独立第二批",
        notifyOnAllDone: false,
        workers: [{ role: "dev", label: "dev_beta", ownedPaths: ["src/beta"], task: "BETA" }],
      },
      { id: "msg_exec_3" },
      turnCtx,
    );
    assert.equal(res4.ok, true);
    assert.notEqual(res4.batchId, res1.batchId);
    assert.equal(rawChat.members.filter((m) => m.role === "dev").length, 2);

    while (holdResolves.length > 0) holdResolves.shift()();
    const devBeta = rawChat.members.find((m) => m.label === "dev_beta");
    await waitFor(
      () =>
        receivedTurns.some((t) => t.memberId === devAlpha.id) &&
        receivedTurns.some((t) => t.memberId === devBeta.id),
    );
  } finally {
    while (holdResolves.length > 0) holdResolves.shift()();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("(d) 4 busy devs (maxDev=4) with rotated workers order queue 100% accurately by label (0 misalignment)", async () => {
  const dir = makeTempDir();
  const held = [];
  const tasksByLabel = new Map();

  let mgr;
  mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(async ({ chatId, memberId, prompt }) => {
      const label = mgr.getRawChat(chatId)?.members?.find((m) => m.id === memberId)?.label || memberId;
      const taskBody = prompt.includes("【你的具体任务】")
        ? prompt.split("【你的具体任务】").pop().trim()
        : prompt.match(/HOLD_[a-z_]+/)?.[0] || prompt.trim();
      const arr = tasksByLabel.get(label) || [];
      arr.push(taskBody);
      tasksByLabel.set(label, arr);
      if (taskBody.startsWith("HOLD_")) {
        await new Promise((r) => held.push(r));
      }
      return { conversation_id: `conv-${memberId}`, response: `ok:${taskBody}`, workLog: [] };
    }),
    logger: makeQuietLogger(),
  });

  try {
    const chat = mgr.createChat({ title: "全忙防错位", defaultCwd: dir, scaling: { maxDev: 4 } });
    const rawChat = mgr.getRawChat(chat.id);
    const mod = rawChat.members.find((m) => m.role === "moderator");

    for (const [label, spec, p] of [
      ["models", "模型层", "src/models"],
      ["assets", "资源管线", "src/assets"],
      ["vfx_engine", "特效引擎", "src/vfx"],
      ["gameplay", "玩法逻辑", "src/gameplay"],
    ]) {
      await mgr.inviteMember(chat.id, { role: "dev", label, specialty: spec, ownedPaths: [p] }, { invitedBy: "我" });
    }
    const membersByLabel = new Map(rawChat.members.filter((m) => m.role === "dev").map((m) => [m.label, m]));

    // Occupy all 4 devs (load = 1 each)
    for (const [label, m] of membersByLabel.entries()) {
      void mgr._enqueueMemberTurn(chat.id, m.id, {
        triggerPrompt: `HOLD_${label}`,
        fromLabel: "我",
      });
    }
    await waitFor(() => held.length === 4);

    // Queue 4 tasks in rotated order [vfx_engine, models, gameplay, assets]
    const res = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        type: "allocate_roles",
        planTitle: "全忙排队防错位",
        notifyOnAllDone: false,
        workers: [
          { role: "dev", label: "vfx_engine", specialty: "新特效", ownedPaths: ["src/vfx/new"], task: "Q_VFX" },
          { role: "dev", label: "models", specialty: "新模型", ownedPaths: ["src/models/new"], task: "Q_MODELS" },
          { role: "dev", label: "gameplay", specialty: "新玩法", ownedPaths: ["src/gameplay/new"], task: "Q_GAMEPLAY" },
          { role: "dev", label: "assets", specialty: "新资源", ownedPaths: ["src/assets/new"], task: "Q_ASSETS" },
        ],
      },
      { id: "msg_queue_rotated" },
      { handoffTargets: new Set(), allocatedBatches: [] },
    );

    assert.equal(res.ok, true);
    assert.equal(rawChat.members.filter((m) => m.role === "dev").length, 4, "must not spawn extra devs");
    assert.deepEqual(
      res.allocations.map((a) => ({ label: a.label, mode: a.mode, taskSummary: a.taskSummary })),
      [
        { label: "vfx_engine", mode: "cap_queued", taskSummary: "Q_VFX" },
        { label: "models", mode: "cap_queued", taskSummary: "Q_MODELS" },
        { label: "gameplay", mode: "cap_queued", taskSummary: "Q_GAMEPLAY" },
        { label: "assets", mode: "cap_queued", taskSummary: "Q_ASSETS" },
      ],
    );

    // Busy members' metadata must NOT be overwritten
    assert.deepEqual(membersByLabel.get("vfx_engine").ownedPaths, ["src/vfx"]);
    assert.equal(membersByLabel.get("vfx_engine").specialty, "特效引擎");

    while (held.length > 0) held.shift()();
    await waitFor(() => mgr.getChat(chat.id).activeDispatch?.status === "completed");

    assert.deepEqual(tasksByLabel.get("vfx_engine"), ["HOLD_vfx_engine", "Q_VFX"]);
    assert.deepEqual(tasksByLabel.get("models"), ["HOLD_models", "Q_MODELS"]);
    assert.deepEqual(tasksByLabel.get("gameplay"), ["HOLD_gameplay", "Q_GAMEPLAY"]);
    assert.deepEqual(tasksByLabel.get("assets"), ["HOLD_assets", "Q_ASSETS"]);
  } finally {
    while (held.length > 0) held.shift()();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("(e) explicit label strictly beats lower load (dev_a load=2 vs dev_b load=1)", async () => {
  const dir = makeTempDir();
  const held = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(async ({ memberId }) => {
      await new Promise((r) => held.push(r));
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    }),
    logger: makeQuietLogger(),
  });

  try {
    const chat = mgr.createChat({ title: "标签优先负载", defaultCwd: dir, scaling: { maxDev: 2 } });
    const rawChat = mgr.getRawChat(chat.id);
    const mod = rawChat.members.find((m) => m.role === "moderator");
    await mgr.inviteMember(chat.id, { role: "dev", label: "dev_a", ownedPaths: ["src/a"] }, { invitedBy: "我" });
    await mgr.inviteMember(chat.id, { role: "dev", label: "dev_b", ownedPaths: ["src/b"] }, { invitedBy: "我" });
    const devA = rawChat.members.find((m) => m.label === "dev_a");
    const devB = rawChat.members.find((m) => m.label === "dev_b");

    // dev_a load = 2 (1 running + 1 queued), dev_b load = 1 (1 running)
    void mgr._enqueueMemberTurn(chat.id, devA.id, { triggerPrompt: "A1", fromLabel: "我" });
    void mgr._enqueueMemberTurn(chat.id, devA.id, { triggerPrompt: "A2", fromLabel: "我" });
    void mgr._enqueueMemberTurn(chat.id, devB.id, { triggerPrompt: "B1", fromLabel: "我" });
    await waitFor(() => held.length === 2);

    const directPick = mgr._findLeastLoadedMember(rawChat, { role: "dev", label: "dev_a" });
    assert.equal(directPick.id, devA.id);

    const res = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        type: "allocate_roles",
        planTitle: "高负载精确绑定",
        notifyOnAllDone: false,
        workers: [{ role: "dev", label: "dev_a", task: "A3" }],
      },
      { id: "msg_uneven" },
      { handoffTargets: new Set(), allocatedBatches: [] },
    );
    assert.equal(res.ok, true);
    assert.equal(res.allocations[0].label, "dev_a");
    assert.equal(res.allocations[0].mode, "cap_queued");
    assert.notEqual(res.allocations[0].memberId, devB.id);
  } finally {
    while (held.length > 0) held.shift()();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("(f) partial busy with explicit label queues on that busy member without hijacking idle peer or spawning duplicate", async () => {
  const dir = makeTempDir();
  const held = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(async ({ memberId }) => {
      await new Promise((r) => held.push(r));
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    }),
    logger: makeQuietLogger(),
  });

  try {
    const chat = mgr.createChat({ title: "部分忙碌强绑定", defaultCwd: dir, scaling: { maxDev: 4 } });
    const rawChat = mgr.getRawChat(chat.id);
    const mod = rawChat.members.find((m) => m.role === "moderator");
    await mgr.inviteMember(
      chat.id,
      { role: "dev", label: "dev_vfx", specialty: "特效", ownedPaths: ["src/vfx"] },
      { invitedBy: "我" },
    );
    await mgr.inviteMember(
      chat.id,
      { role: "dev", label: "dev_models", specialty: "模型", ownedPaths: ["src/models"] },
      { invitedBy: "我" },
    );
    const devVfx = rawChat.members.find((m) => m.label === "dev_vfx");
    const devModels = rawChat.members.find((m) => m.label === "dev_models");

    void mgr._enqueueMemberTurn(chat.id, devVfx.id, { triggerPrompt: "HOLD_VFX", fromLabel: "我" });
    await waitFor(() => mgr._isMemberIdle(chat.id, devVfx.id) === false);
    assert.equal(mgr._isMemberIdle(chat.id, devModels.id), true);

    const res = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        type: "allocate_roles",
        planTitle: "继续给特效研发派活",
        notifyOnAllDone: false,
        workers: [{ role: "dev", label: "dev_vfx", specialty: "覆写", ownedPaths: ["src/vfx/sub"], task: "VFX_2" }],
      },
      { id: "msg_partial_busy" },
      { handoffTargets: new Set(), allocatedBatches: [] },
    );

    assert.equal(res.ok, true);
    assert.equal(rawChat.members.filter((m) => m.role === "dev").length, 2, "must not spawn dev_vfx-2");
    assert.equal(res.allocations[0].memberId, devVfx.id);
    assert.equal(res.allocations[0].label, "dev_vfx");
    assert.equal(res.allocations[0].mode, "cap_queued");
    assert.equal(mgr._isMemberIdle(chat.id, devModels.id), true, "must not hijack idle dev_models");
    assert.equal(devVfx.specialty, "特效", "must not overwrite busy member specialty");
    assert.deepEqual(devVfx.ownedPaths, ["src/vfx"], "must not overwrite busy member ownedPaths");
    assert.deepEqual(devModels.ownedPaths, ["src/models"], "must not touch idle peer ownedPaths");
  } finally {
    while (held.length > 0) held.shift()();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("(g) unlabeled dispatch matches ownedPaths segment boundary and specialty, while generic tasks balance 2+2", async () => {
  const dir = makeTempDir();
  const held = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(async ({ memberId }) => {
      await new Promise((r) => held.push(r));
      return { conversation_id: `conv-${memberId}`, response: "ok", workLog: [] };
    }),
    logger: makeQuietLogger(),
  });

  try {
    const chat = mgr.createChat({ title: "路径与专长匹配", defaultCwd: dir, scaling: { maxDev: 4 } });
    const rawChat = mgr.getRawChat(chat.id);
    const mod = rawChat.members.find((m) => m.role === "moderator");

    await mgr.inviteMember(
      chat.id,
      { role: "dev", label: "dev_a", specialty: "核心模块", ownedPaths: ["./src/a/"] },
      { invitedBy: "我" },
    );
    await mgr.inviteMember(
      chat.id,
      { role: "dev", label: "dev_app", specialty: "应用层", ownedPaths: ["src/app"] },
      { invitedBy: "我" },
    );
    const devA = rawChat.members.find((m) => m.label === "dev_a");
    const devApp = rawChat.members.find((m) => m.label === "dev_app");

    // 1. Idle reuse prefers ownedPaths overlap (src/a/foo.js -> dev_a, src/app/main.js -> dev_app)
    const reuseA = mgr._findReusableIdleMember(rawChat, { role: "dev", ownedPaths: ["src/a/foo.js"] });
    assert.equal(reuseA.id, devA.id);
    const reuseApp = mgr._findReusableIdleMember(rawChat, { role: "dev", ownedPaths: ["src/app/main.js"] });
    assert.equal(reuseApp.id, devApp.id);

    // 2. Unlabeled dispatch with overlapping ownedPaths queues onto BUSY owner instead of hijacking idle peer
    void mgr._enqueueMemberTurn(chat.id, devA.id, { triggerPrompt: "HOLD_A", fromLabel: "我" });
    await waitFor(() => mgr._isMemberIdle(chat.id, devA.id) === false);

    const pathQueueRes = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        type: "allocate_roles",
        planTitle: "同路径防并发",
        notifyOnAllDone: false,
        workers: [{ role: "dev", ownedPaths: ["src/a/sub/file.js"], task: "MODIFY_A_SUB" }],
      },
      { id: "msg_path_busy" },
      { handoffTargets: new Set(), allocatedBatches: [] },
    );
    assert.equal(pathQueueRes.ok, true);
    assert.equal(pathQueueRes.allocations[0].memberId, devA.id);
    assert.equal(pathQueueRes.allocations[0].mode, "cap_queued");
    assert.equal(mgr._isMemberIdle(chat.id, devApp.id), true, "src/a must not spill to src/app owner");

    // 2b. New unmatched label + overlapping ownedPaths in shared worktree still queues onto busy owner without spawning
    const newLabelOverlapRes = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        type: "allocate_roles",
        planTitle: "新标签同路径防并发",
        notifyOnAllDone: false,
        workers: [{ role: "dev", label: "dev_a_new", ownedPaths: ["src/a/sub2.js"], task: "MODIFY_A_SUB2" }],
      },
      { id: "msg_new_label_path_busy" },
      { handoffTargets: new Set(), allocatedBatches: [] },
    );
    assert.equal(newLabelOverlapRes.ok, true);
    assert.equal(rawChat.members.filter((m) => m.role === "dev").length, 2, "must not spawn concurrent writer for overlapping ownedPaths");
    assert.equal(newLabelOverlapRes.allocations[0].memberId, devA.id);
    assert.equal(newLabelOverlapRes.allocations[0].mode, "cap_queued");
    assert.equal(mgr._isMemberIdle(chat.id, devApp.id), true, "must not hijack idle peer");

    // 3. _findLeastLoadedMember: ownedPaths (src/a vs src/app) and exact specialty beat lower load
    void mgr._enqueueMemberTurn(chat.id, devApp.id, { triggerPrompt: "HOLD_APP", fromLabel: "我" });
    await waitFor(() => held.length === 2);
    // devA load is now 3 (running HOLD_A + queued MODIFY_A_SUB + MODIFY_A_SUB2), devApp load is 1 (running HOLD_APP)
    assert.equal(mgr._findLeastLoadedMember(rawChat, { role: "dev", ownedPaths: ["src/a/x.js"] }).id, devA.id);
    assert.equal(mgr._findLeastLoadedMember(rawChat, { role: "dev", ownedPaths: ["src/app/x.js"] }).id, devApp.id);
    assert.equal(mgr._findLeastLoadedMember(rawChat, { role: "dev", specialty: "核心模块" }).id, devA.id);

    // 3b. isolateWorktree: true + overlapping ownedPaths spawns independently instead of queuing onto busy owner
    const isoSpawnRes = await mgr._executeGroupAction(
      rawChat,
      mod,
      {
        type: "allocate_roles",
        planTitle: "隔离工作树独立扩容",
        notifyOnAllDone: false,
        workers: [{ role: "dev", label: "dev_iso", ownedPaths: ["src/a/iso.js"], isolateWorktree: true, task: "ISO_TASK" }],
      },
      { id: "msg_iso_overlap" },
      { handoffTargets: new Set(), allocatedBatches: [] },
    );
    assert.equal(isoSpawnRes.ok, true);
    assert.equal(rawChat.members.filter((m) => m.role === "dev").length, 3, "isolateWorktree must spawn independently");
    assert.equal(isoSpawnRes.allocations[0].label, "dev_iso");
    assert.equal(isoSpawnRes.allocations[0].mode, "spawned");
    assert.notEqual(isoSpawnRes.allocations[0].memberId, devA.id);

    // 3c. findBusyOwnedPathsOwner skips members in isolated/owned worktrees
    assert.equal(
      findBusyOwnedPathsOwner(
        [
          { id: "m_iso", role: "dev", engine: "agy", ownedPaths: ["src/iso"], isolateWorktree: true },
          { id: "m_wt", role: "dev", engine: "agy", ownedPaths: ["src/iso"], ownedWorktree: true },
        ],
        { role: "dev", ownedPaths: ["src/iso/a.js"], isMemberIdle: () => false },
      ),
      null,
    );

    // 4. Generic unlabeled/unspecialized/unpathed tasks balance evenly 2+2 across 2 devs
    const balChat = mgr.createChat({ title: "通用负载均衡", defaultCwd: dir, scaling: { enabled: false, maxDev: 2 } });
    const rawBal = mgr.getRawChat(balChat.id);
    const balMod = rawBal.members.find((m) => m.role === "moderator");
    await mgr.inviteMember(balChat.id, { role: "dev", label: "bal_1" }, { invitedBy: "我" });
    await mgr.inviteMember(balChat.id, { role: "dev", label: "bal_2" }, { invitedBy: "我" });
    const balRes = await mgr._executeGroupAction(
      rawBal,
      balMod,
      {
        type: "allocate_roles",
        planTitle: "通用4任务",
        notifyOnAllDone: false,
        workers: [
          { role: "dev", task: "G1" },
          { role: "dev", task: "G2" },
          { role: "dev", task: "G3" },
          { role: "dev", task: "G4" },
        ],
      },
      { id: "msg_bal_generic" },
      { handoffTargets: new Set(), allocatedBatches: [] },
    );
    assert.equal(balRes.ok, true);
    const counts = new Map();
    for (const a of balRes.allocations) counts.set(a.label, (counts.get(a.label) || 0) + 1);
    assert.equal(counts.get("bal_1"), 2);
    assert.equal(counts.get("bal_2"), 2);
  } finally {
    while (held.length > 0) held.shift()();
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
