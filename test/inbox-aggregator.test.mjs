import test from "node:test";
import assert from "node:assert/strict";
import { InboxAggregator, INBOX_ITEM_TYPES, INBOX_PRIORITY_RANK } from "../src/inbox-aggregator.mjs";

test("InboxAggregator aggregates all 6 item types with accurate counts and total", () => {
  const baseTs = 1_750_000_000_000;
  const chats = [
    {
      id: "chat_1",
      title: "核心交易重构",
      status: "active",
      updatedAt: baseTs + 1000,
      pendingQuestions: [
        {
          id: "q_1",
          status: "pending",
          title: "确认数据库迁移策略",
          context: "是否允许停机窗口执行 DDL",
          createdAt: baseTs + 5000,
          asker: { memberId: "mem_mod", label: "主管理" },
          questions: [{ question: "选择在线迁移还是低峰期窗口？" }],
        },
        {
          id: "q_answered",
          status: "answered",
          title: "已回答的问题应忽略",
          createdAt: baseTs + 6000,
        },
      ],
      members: [
        {
          id: "mem_mr_1",
          role: "mr_review",
          label: "MR评审",
          status: "reviewing",
          mr: {
            repoName: "example-server",
            mrId: "428",
            title: "feat: inbox aggregator",
            mrUrl: "https://github.com/acme/example-server/pull/428",
            autoMerge: false,
            checkpointsSummary: {
              allPass: true,
              approvedUsers: ["Alice"],
            },
            updatedAt: baseTs + 3000,
          },
        },
        {
          id: "mem_dev_err",
          role: "dev",
          label: "研发·后端",
          status: "error",
          lastError: "单元测试编译失败：missing export",
          updatedAt: baseTs + 2500,
        },
        {
          id: "mem_dev_ok",
          role: "dev",
          label: "研发·前端",
          status: "idle",
        },
      ],
      activeDispatch: {
        id: "batch_wave1",
        title: "Wave 1 并行构建",
        status: "completed",
        completedAt: baseTs + 4000,
        tasks: [
          { memberId: "mem_a", status: "done" },
          { memberId: "mem_b", status: "done" },
        ],
      },
    },
    {
      id: "chat_archived",
      title: "已归档旧对话",
      status: "archived",
      pendingQuestions: [{ id: "q_old", status: "pending", title: "不应出现在收件箱", createdAt: baseTs + 9000 }],
      members: [{ id: "mem_old", role: "dev", label: "旧研发", status: "error", lastError: "old" }],
    },
  ];

  const approvals = [
    {
      id: "ap_1",
      status: "pending",
      chatId: "chat_1",
      tool: "shell",
      command: "git push origin feature/inbox",
      risk: "high",
      memberLabel: "研发·后端",
      createdAt: baseTs + 4500,
    },
    {
      id: "ap_done",
      status: "approved",
      chatId: "chat_1",
      tool: "shell",
      command: "ls",
      createdAt: baseTs + 8000,
    },
  ];

  const automationRuns = [
    {
      id: "run_fail_1",
      automationId: "auto_nightly",
      automationName: "夜间回归巡检",
      chatId: "chat_1",
      status: "failed",
      error: "Smoke test exited with code 1",
      finishedAt: baseTs + 3500,
    },
    {
      id: "run_ok_1",
      automationId: "auto_daily",
      automationName: "每日健康检查",
      status: "completed",
      ok: true,
      finishedAt: baseTs + 9500,
    },
  ];

  const agg = new InboxAggregator({
    getChats: () => chats,
    getPendingApprovals: () => approvals,
    getRecentAutomationRuns: () => automationRuns,
    now: () => baseTs + 10_000,
  });

  const snap = agg.buildSnapshot();

  assert.equal(snap.total, 6);
  assert.equal(snap.items.length, 6);
  for (const t of INBOX_ITEM_TYPES) {
    assert.equal(snap.counts[t], 1, `expected count 1 for type ${t}`);
  }
  assert.deepEqual(snap.priorityCounts, { critical: 2, high: 3, normal: 1 });
  assert.equal(snap.updatedAt, baseTs + 10_000);

  // Archived chat items must not appear
  assert.ok(!snap.items.some((it) => it.chatId === "chat_archived"));
});

test("InboxAggregator sorts strictly by priority (critical > high > normal) then timestamp desc", () => {
  const base = 1_750_000_000_000;
  const agg = new InboxAggregator({
    getChats: () => [
      {
        id: "c1",
        title: "排序验证对话",
        status: "active",
        pendingQuestions: [
          { id: "q_older", status: "pending", title: "较早问题", createdAt: base + 1000 },
          { id: "q_newer", status: "pending", title: "最新问题", createdAt: base + 5000 },
        ],
        members: [
          {
            id: "m_err_old",
            role: "dev",
            label: "研发A",
            status: "error",
            updatedAt: base + 2000,
          },
          {
            id: "m_mr_mid",
            role: "mr_review",
            label: "MR评审",
            status: "blocked",
            mr: { repoName: "repo", mrId: "12", updatedAt: base + 6000 },
          },
        ],
        activeDispatch: {
          id: "b_norm_new",
          title: "普通完成批次",
          status: "completed",
          completedAt: base + 99_999, // even with newest timestamp, normal stays below critical & high
          tasks: [{ status: "done" }],
        },
      },
    ],
    getPendingApprovals: () => [
      {
        id: "ap_mid",
        status: "pending",
        chatId: "c1",
        tool: "rm",
        createdAt: base + 3000,
      },
    ],
    getRecentAutomationRuns: () => [
      {
        id: "auto_newest_high",
        automationName: "构建巡检",
        status: "failed",
        finishedAt: base + 9000,
      },
    ],
  });

  const { items } = agg.buildSnapshot();
  assert.deepEqual(
    items.map((it) => `${it.priority}:${it.id}`),
    [
      "critical:question:c1:q_newer",
      "critical:approval:ap_mid",
      "critical:question:c1:q_older",
      "high:automation:auto_newest_high",
      "high:mr:c1:m_mr_mid:12",
      "high:member_error:c1:m_err_old",
      "normal:batch:c1:b_norm_new",
    ],
  );

  // Verify rank invariants
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1];
    const cur = items[i];
    const prevRank = INBOX_PRIORITY_RANK[prev.priority];
    const curRank = INBOX_PRIORITY_RANK[cur.priority];
    assert.ok(prevRank >= curRank);
    if (prevRank === curRank) {
      assert.ok(prev.ts >= cur.ts);
    }
  }
});

test("InboxAggregator supports dismiss, external dismissedSet sharing, and clearDismissed", () => {
  const sharedDismissed = new Set();
  const agg = new InboxAggregator({
    dismissedSet: sharedDismissed,
    getChats: () => [
      {
        id: "c1",
        title: "忽略测试",
        status: "active",
        pendingQuestions: [
          { id: "q1", status: "pending", title: "问题1", createdAt: 2000 },
          { id: "q2", status: "pending", title: "问题2", createdAt: 1000 },
        ],
        members: [{ id: "m1", role: "qa", label: "测试", status: "interrupted", updatedAt: 1500 }],
      },
    ],
  });

  const before = agg.buildSnapshot();
  assert.equal(before.total, 3);
  assert.equal(before.counts.pending_question, 2);
  assert.equal(before.counts.member_error, 1);

  assert.equal(agg.dismiss("question:c1:q1"), true);
  assert.equal(agg.dismiss(""), false);
  assert.equal(sharedDismissed.has("question:c1:q1"), true);
  assert.equal(agg.isDismissed("question:c1:q1"), true);

  const afterDismiss = agg.buildSnapshot();
  assert.equal(afterDismiss.total, 2);
  assert.equal(afterDismiss.counts.pending_question, 1);
  assert.equal(afterDismiss.counts.member_error, 1);
  assert.ok(!afterDismiss.items.some((i) => i.id === "question:c1:q1"));

  // includeDismissed option exposes everything for inspection
  const fullSnap = agg.buildSnapshot({ includeDismissed: true });
  assert.equal(fullSnap.total, 3);

  const cleared = agg.clearDismissed();
  assert.equal(cleared, 1);
  assert.equal(sharedDismissed.size, 0);

  const afterClear = agg.buildSnapshot();
  assert.equal(afterClear.total, 3);
  assert.equal(afterClear.counts.pending_question, 2);
});

test("InboxAggregator avoids double-counting failed MR member and deduplicates batches/approvals", () => {
  const agg = new InboxAggregator({
    getChats: () => [
      {
        id: "c_edge",
        title: "边界验证",
        status: "active",
        pendingApprovals: [
          { id: "ap_dup", status: "pending", tool: "write", createdAt: 5000 },
        ],
        members: [
          {
            id: "m_mr_fail",
            role: "mr_review",
            label: "MR评审",
            status: "failed",
            mr: {
              repoName: "agent-workbench",
              mrId: "77",
              lastError: "Review API 500",
              updatedAt: 4000,
            },
          },
          {
            id: "m_mr_merged",
            role: "mr_review",
            label: "已合并MR",
            status: "merged",
            mr: {
              repoName: "agent-workbench",
              mrId: "76",
              checkpointsSummary: { allPass: true },
            },
          },
          {
            id: "m_peer",
            role: "mr_review",
            mrReviewMode: "peer_review",
            label: "他人MR评审",
            status: "waiting_approval",
            peerMr: { repoName: "example-web", mrId: "99", title: "fix css", updatedAt: 4200 },
          },
        ],
        activeDispatch: {
          id: "batch_dup",
          title: "部分失败批次",
          status: "partial_failed",
          completedAt: 3000,
          tasks: [{ status: "done" }, { status: "error" }],
        },
        timeline: [
          {
            ts: 3000,
            meta: {
              eventType: "dispatch_batch_done",
              batchId: "batch_dup",
              title: "部分失败批次",
              total: 2,
              completed: 1,
              failed: 1,
            },
          },
        ],
      },
    ],
    getPendingApprovals: () => [
      { id: "ap_dup", status: "pending", chatId: "c_edge", tool: "write", createdAt: 5000 },
    ],
  });

  const snap = agg.buildSnapshot();
  assert.equal(snap.counts.pending_approval, 1);
  assert.equal(snap.counts.mr_attention, 2); // failed author MR + waiting peer MR; merged MR excluded
  assert.equal(snap.counts.member_error, 0); // failed MR member is not duplicated as member_error
  assert.equal(snap.counts.batch_done, 1); // deduped across activeDispatch and timeline
  const batchItem = snap.items.find((i) => i.type === "batch_done");
  assert.equal(batchItem.priority, "high"); // partial_failed elevated to high
  assert.equal(batchItem.meta.partialFailed, true);
});

test("InboxAggregator maps real automation-store taskId/taskName fields for failed runs", () => {
  const agg = new InboxAggregator({
    getChats: () => [],
    getRecentAutomationRuns: () => [
      {
        id: "run_1750000100_ab12",
        taskId: "auto_1750000000_cd34",
        taskName: "每日构建巡检",
        trigger: "schedule",
        status: "failed",
        startedAt: 1_750_000_100_000,
        finishedAt: 1_750_000_120_000,
        error: "exit code 2: lint failed",
        chatId: "",
      },
      {
        taskId: "auto_no_run_id",
        taskName: "依赖安全扫描",
        status: "error",
        finishedAt: 1_750_000_110_000,
        error: "timeout",
      },
    ],
  });

  const snap = agg.buildSnapshot();
  assert.equal(snap.total, 2);
  assert.equal(snap.counts.automation_failed, 2);

  const first = snap.items[0];
  assert.equal(first.id, "automation:run_1750000100_ab12");
  assert.equal(first.title, "定时任务「每日构建巡检」执行失败");
  assert.equal(first.chatTitle, "每日构建巡检");
  assert.equal(first.meta.automationId, "auto_1750000000_cd34");
  assert.equal(first.meta.automationName, "每日构建巡检");
  assert.equal(first.meta.taskId, "auto_1750000000_cd34");
  assert.equal(first.meta.taskName, "每日构建巡检");

  const second = snap.items[1];
  assert.equal(second.id, "automation:auto_no_run_id_1750000110000");
  assert.equal(second.title, "定时任务「依赖安全扫描」执行失败");
  assert.equal(second.meta.automationId, "auto_no_run_id");
});

test("InboxAggregator degrades gracefully when data providers throw or return invalid shapes", () => {
  const agg = new InboxAggregator({
    getChats: () => {
      throw new Error("boom");
    },
    getPendingApprovals: () => null,
    getRecentAutomationRuns: () => "not-an-array",
  });
  const snap = agg.buildSnapshot();
  assert.equal(snap.total, 0);
  assert.deepEqual(snap.items, []);
  assert.deepEqual(snap.counts, {
    pending_question: 0,
    pending_approval: 0,
    mr_attention: 0,
    member_error: 0,
    batch_done: 0,
    automation_failed: 0,
  });
});
