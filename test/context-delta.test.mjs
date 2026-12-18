import test from "node:test";
import assert from "node:assert/strict";

import { ContextDeltaTracker } from "../src/collab/context-delta.mjs";
import { estimateTokenCount } from "../src/collab/prompt-engine.mjs";

function makeFixtureChat() {
  return {
    id: "chat_delta_1",
    title: "架构优化与性能提速",
    defaultCwd: "/workspace/repo-a",
    previewDomain: "perf-opt.localhost",
    worktree: {
      worktreePath: "/workspace/repo-a/state/worktrees/opt-1",
      branch: "feat/opt",
    },
    linkedSession: {
      sessionId: "sess_ext_99",
      sessionTitle: "性能专项群",
      channel: "webhook",
      lastSenderName: "Alice",
      lastSenderId: "u_1",
      lastMsgId: "ext_m_1",
      autoReplyOnComplete: false,
    },
    scaling: {
      enabled: true,
      maxDev: 4,
      maxQa: 3,
      maxTotalDynamic: 8,
    },
    activeDispatch: {
      id: "batch_1",
      title: "Wave 1 并行研发",
      status: "running",
      reason: "路径互斥并行提速",
      tasks: [
        {
          memberId: "m_dev1",
          memberLabel: "研发·提示词",
          status: "running",
          ownedPaths: ["src/collab/prompt-engine.mjs", "src/collab/context-delta.mjs"],
          taskSummary: "实现分层 Prompt 与 Hash-Diff 快照",
        },
        {
          memberId: "m_dev2",
          memberLabel: "研发·流式池",
          status: "running",
          ownedPaths: ["src/runtime/session-pool-manager.mjs"],
          taskSummary: "实现常驻会话池与实时解析",
        },
      ],
    },
    members: [
      { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" },
      {
        id: "m_dev1",
        role: "dev",
        label: "研发·提示词",
        roleTag: "研发",
        dynamic: true,
        status: "running",
        specialty: "Prompt与调度",
        ownedPaths: ["src/collab/prompt-engine.mjs"],
        currentTask: "实现 Wave 1 模块",
        lastSeenMsgId: "",
      },
      {
        id: "m_dev2",
        role: "dev",
        label: "研发·流式池",
        roleTag: "研发",
        dynamic: true,
        status: "running",
        specialty: "流式会话池",
        ownedPaths: ["src/runtime/session-pool-manager.mjs"],
        currentTask: "实现常驻池",
      },
      {
        id: "m_mr",
        role: "mr_review",
        engine: "mr_gateway",
        label: "MR评审",
        roleTag: "MR 评审",
        status: "reviewing",
        pairedDevMemberId: "m_dev1",
        mr: {
          repoName: "demo-repo",
          mrId: "123",
          sourceBranch: "feat/opt",
          targetBranch: "main",
          round: 1,
          autoMerge: false,
          currentReviewer: { name: "ReviewerBot" },
          checkpointsSummary: { allPass: false, approvedUsers: [] },
          mrUrl: "https://github.com/example/demo-repo/pull/123",
        },
      },
    ],
    timeline: [
      {
        id: "msg_1",
        ts: 1760000000000,
        sender: { memberId: "owner", label: "我" },
        text: "请优化整体 Token 消耗并加速响应",
      },
      {
        id: "msg_2",
        ts: 1760000005000,
        sender: { memberId: "m_mod", label: "主管理" },
        text: "已启动 Wave 1 四路并行研发批次",
      },
    ],
  };
}

test("ContextDeltaTracker outputs compact full snapshot on turn 1 and empty on unchanged turn 2", () => {
  const tracker = new ContextDeltaTracker();
  const chat = makeFixtureChat();
  const member = chat.members[1]; // m_dev1
  const workspace = { name: "DemoWS", folders: ["/workspace/repo-a"] };
  const runtimes = new Map([
    ["chat_delta_1:m_dev1", { busy: true, startedAt: 1000, lastActivity: "编写 prompt-engine" }],
    ["chat_delta_1:m_dev2", { busy: true, startedAt: 1000, lastActivity: "编写 stream-parser" }],
  ]);
  const queues = new Map([["chat_delta_1:m_dev1", []]]);

  // Turn 1: full compact snapshot
  const s1 = tracker.buildSnapshot({
    chat,
    member,
    runtimeLookup: runtimes,
    queueLookup: queues,
    workspace,
  });

  assert.equal(s1.isEmpty, false);
  assert.deepEqual(s1.changedSections, ["header", "scaling", "batches", "members", "messages"]);
  assert.equal(s1.deltaCount, 2);
  assert.ok(s1.estimatedTokens > 0);
  assert.match(s1.text, /架构优化与性能提速/);
  assert.match(s1.text, /Wave 1 并行研发/);
  assert.match(s1.text, /研发·提示词/);
  assert.match(s1.text, /增量消息 \(2\)/);

  // Mark member as having seen up to msg_2
  member.lastSeenMsgId = "msg_2";

  // Turn 2: zero metadata changes + zero new messages (even if startedAt elapsed time changed!)
  runtimes.set("chat_delta_1:m_dev1", { busy: true, startedAt: 999999, lastActivity: "编写 prompt-engine" });
  const s2 = tracker.buildSnapshot({
    chat,
    member,
    runtimeLookup: runtimes,
    queueLookup: queues,
    workspace,
  });

  assert.equal(s2.isEmpty, true);
  assert.equal(s2.text, "");
  assert.deepEqual(s2.changedSections, []);
  assert.equal(s2.deltaCount, 0);
  assert.equal(s2.estimatedTokens, 0);
});

test("ContextDeltaTracker reduces follow-up snapshot tokens by >= 85% when only 1 new message arrives", () => {
  const tracker = new ContextDeltaTracker();
  const chat = makeFixtureChat();
  const member = chat.members[1];
  const workspace = { name: "DemoWS", folders: ["/workspace/repo-a"] };
  const watches = [
    {
      id: "w_1",
      memberLabel: "测试·回归",
      target: "background",
      tabId: "tab_1",
      reason: "等待登录完成",
      until: { urlNotContains: ["/login"] },
      lastUrl: "https://perf-opt.localhost/login",
    },
  ];

  const full = tracker.buildSnapshot({
    chat,
    member,
    workspace,
    activeWatches: watches,
  });

  // Member has now seen msg_2; one new message arrives, metadata unchanged
  member.lastSeenMsgId = "msg_2";
  chat.timeline.push({
    id: "msg_3",
    ts: 1760000010000,
    sender: { memberId: "m_dev2", label: "研发·流式池" },
    text: "stream-delta-parser 已就绪",
  });

  // Even if volatile non-semantic watch polling fields change, watchesHash must NOT invalidate
  const watchesTurn2 = [{ ...watches[0], lastCheckedAt: 1760000010000, checkCount: 42 }];
  const delta = tracker.buildSnapshot({
    chat,
    member,
    workspace,
    activeWatches: watchesTurn2,
  });

  assert.equal(delta.isEmpty, false);
  assert.deepEqual(delta.changedSections, ["messages"]);
  assert.equal(delta.deltaCount, 1);
  assert.match(delta.text, /stream-delta-parser 已就绪/);
  assert.equal(delta.text.includes("架构优化与性能提速"), false);

  const reductionPct = ((full.estimatedTokens - delta.estimatedTokens) / full.estimatedTokens) * 100;
  assert.ok(
    reductionPct >= 85,
    `Expected >=85% follow-up snapshot token reduction, got ${reductionPct.toFixed(1)}% (${delta.estimatedTokens} vs ${full.estimatedTokens})`,
  );
});

test("ContextDeltaTracker emits only changed sections and signals cleared batches/watches", () => {
  const tracker = new ContextDeltaTracker();
  const chat = makeFixtureChat();
  const member = chat.members[0]; // moderator
  const watches = [{ id: "w_9", memberLabel: "研发·提示词", reason: "扫码", until: { urlChanged: true } }];

  // Turn 1 full
  tracker.buildSnapshot({ chat, member, activeWatches: watches });
  member.lastSeenMsgId = "msg_2";

  // Turn 2: only batches progress changes (task 0 done)
  chat.activeDispatch.tasks[0].status = "done";
  const s2 = tracker.buildSnapshot({ chat, member, activeWatches: watches });
  assert.deepEqual(s2.changedSections, ["batches"]);
  assert.match(s2.text, /1\/2/);
  assert.equal(s2.text.includes("[对话]"), false);
  assert.equal(s2.text.includes("[成员"), false);

  // Turn 3: batches and watches are both cleared
  chat.activeDispatch = null;
  const s3 = tracker.buildSnapshot({ chat, member, activeWatches: [] });
  assert.deepEqual(s3.changedSections, ["batches", "watches"]);
  assert.match(s3.text, /已结束/);
  assert.match(s3.text, /已清空/);

  // Turn 4: still cleared -> empty snapshot (no repeated clear notices)
  const s4 = tracker.buildSnapshot({ chat, member, activeWatches: [] });
  assert.equal(s4.isEmpty, true);
  assert.deepEqual(s4.changedSections, []);
});

test("ContextDeltaTracker supports forceFull, lookup polymorphism, excludeMsgId, reset/resetChat, and getStats", () => {
  const tracker = new ContextDeltaTracker({ maxTrackedKeys: 20 });
  const chat = makeFixtureChat();
  const m0 = chat.members[0];
  const m1 = chat.members[1];

  // Test function-based lookups (both 1-arg and 2-arg)
  const rtByKey = (key) => (key.endsWith("m_dev1") ? { busy: true, lastActivity: "测试中" } : null);
  const qByPair = (_chatId, memberId) => (memberId === "m_dev1" ? 2 : 0);

  const s1 = tracker.buildSnapshot({
    chat,
    member: m0,
    excludeMsgId: "msg_2",
    runtimeLookup: rtByKey,
    queueLookup: qByPair,
  });
  assert.equal(s1.deltaCount, 1); // msg_2 excluded
  assert.match(s1.text, /排队=2/);

  // Self messages are skipped
  chat.timeline.push({
    id: "msg_self",
    ts: 1760000020000,
    sender: { memberId: m0.id, label: m0.label },
    text: "主管理自己的消息",
  });
  m0.lastSeenMsgId = "msg_2";
  const s2 = tracker.buildSnapshot({ chat, member: m0, runtimeLookup: rtByKey, queueLookup: qByPair });
  assert.equal(s2.isEmpty, true);

  // forceFull bypasses cache and re-emits full snapshot
  const sForced = tracker.buildSnapshot({
    chat,
    member: m0,
    runtimeLookup: rtByKey,
    queueLookup: qByPair,
    forceFull: true,
  });
  assert.equal(sForced.isEmpty, false);
  assert.ok(sForced.changedSections.includes("header"));
  assert.ok(sForced.changedSections.includes("members"));

  // Track second member under same chat
  tracker.buildSnapshot({ chat, member: m1 });
  assert.equal(tracker.getStats().trackedKeys, 2);

  // reset single key
  assert.equal(tracker.reset(`${chat.id}:${m0.id}`), true);
  assert.equal(tracker.reset("nonexistent:key"), false);
  assert.equal(tracker.getStats().trackedKeys, 1);

  // resetChat clears all remaining members of chat
  assert.equal(tracker.resetChat(chat.id), 1);
  assert.equal(tracker.getStats().trackedKeys, 0);

  const stats = tracker.getStats();
  assert.equal(stats.totalSnapshots, 4);
  assert.equal(stats.fullSnapshots, 3);
  assert.equal(stats.deltaSnapshots, 1);
  assert.equal(stats.emptySnapshots, 1);
  assert.equal(stats.hitRatePct, 100);
  assert.ok(stats.estimatedTokensSaved > 0);
  assert.ok(estimateTokenCount(sForced.text) === sForced.estimatedTokens);
});
