import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  InboxAggregator,
  INBOX_ITEM_TYPES,
  INBOX_PRIORITY_RANK,
  INBOX_STATE_VERSION,
  DEFAULT_STALE_ERROR_TTL_MS,
} from "../src/inbox-aggregator.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function makeTempStatePath(name = "inbox-state.json") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-agg-test-"));
  return {
    dir,
    filePath: path.join(dir, name),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("InboxAggregator aggregates all 6 actionable item types with accurate counts, badgeCount, and metadata", () => {
  const baseTs = 1_750_000_000_000;
  const longQuestion = "请确认是否采用在线双写迁移方案".repeat(12); // > 120 chars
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
          questions: [
            {
              header: "迁移模式",
              question: longQuestion,
              options: [
                { label: "在线双写" },
                { label: "停机窗口" },
                { label: "影子库切换" },
                { label: "分批灰度" },
                { label: "第五个应被截断" },
              ],
            },
            {
              header: "回滚策略",
              question: "是否需要保留双写回滚 24 小时？",
              options: ["保留 24h", "立即切单写"],
            },
            {
              header: "第三题应被省略",
              question: "不应出现在前 2 题预览",
              options: ["A"],
            },
          ],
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
          id: "mem_mod",
          role: "moderator",
          label: "主管理",
          status: "idle",
          runtime: { busy: false },
        },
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
        id: "batch_wave1_fail",
        title: "Wave 1 并行构建",
        status: "partial_failed",
        completedAt: baseTs + 4000,
        tasks: [
          { memberId: "mem_a", status: "done" },
          { memberId: "mem_b", status: "error" },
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
      toolName: "run_command",
      command: "git push origin feature/inbox",
      reason: "推送代码到远端分支",
      riskLevel: "high",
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
  assert.equal(snap.badgeCount, 6);
  assert.equal(snap.dismissedCount, 0);
  assert.equal(snap.items.length, 6);
  for (const t of INBOX_ITEM_TYPES) {
    assert.equal(snap.counts[t], 1, `expected count 1 for type ${t}`);
  }
  assert.deepEqual(snap.priorityCounts, { critical: 2, high: 4, normal: 0 });
  assert.equal(snap.updatedAt, baseTs + 10_000);

  // Verify pending_question meta.questionsPreview truncation and slicing
  const qItem = snap.items.find((it) => it.type === "pending_question");
  assert.equal(qItem.meta.questionsPreview.length, 2);
  assert.equal(qItem.meta.questionsPreview[0].header, "迁移模式");
  assert.ok(qItem.meta.questionsPreview[0].question.length <= 120);
  assert.ok(qItem.meta.questionsPreview[0].question.endsWith("…"));
  assert.deepEqual(qItem.meta.questionsPreview[0].options, ["在线双写", "停机窗口", "影子库切换", "分批灰度"]);
  assert.equal(qItem.meta.questionsPreview[1].header, "回滚策略");
  assert.deepEqual(qItem.meta.questionsPreview[1].options, ["保留 24h", "立即切单写"]);

  // Verify pending_approval meta completeness
  const apItem = snap.items.find((it) => it.type === "pending_approval");
  assert.equal(apItem.meta.approvalId, "ap_1");
  assert.equal(apItem.meta.chatId, "chat_1");
  assert.equal(apItem.meta.tool, "run_command");
  assert.equal(apItem.meta.risk, "high");
  assert.equal(apItem.meta.command, "git push origin feature/inbox");
  assert.equal(apItem.meta.reason, "推送代码到远端分支");
  assert.equal(apItem.meta.memberLabel, "研发·后端");

  // Archived chat items must not appear
  assert.ok(!snap.items.some((it) => it.chatId === "chat_archived"));
});

test("batch_done filters normal completed/done batches and suppresses busy moderator, newer owner msg, automation chats, seenAt, and >7d stale", () => {
  const now = 1_750_000_000_000;
  const agg = new InboxAggregator({
    now: () => now,
    getChats: () => [
      {
        id: "c_completed_noise",
        title: "普通完成噪音",
        status: "active",
        members: [{ id: "m_mod", role: "moderator", status: "idle" }],
        activeDispatch: {
          id: "b_ok",
          title: "成功批次",
          status: "completed",
          completedAt: now - 1000,
          tasks: [{ status: "done" }, { status: "done" }],
        },
        recentBatches: [
          { id: "b_done", title: "Done 批次", status: "done", completedAt: now - 500, tasks: [{ status: "done" }] },
          // partial_failed with 0 failed and 0 aborted should not enter
          { id: "b_zero_fail", title: "空异常批次", status: "partial_failed", failed: 0, aborted: 0, completedAt: now - 500 },
        ],
      },
      {
        id: "c_mod_busy",
        title: "主管理接管中",
        status: "active",
        members: [{ id: "m_mod", role: "moderator", status: "idle", runtime: { busy: true } }],
        activeDispatch: {
          id: "b_fail_busy",
          title: "主管理正在汇总的失败批次",
          status: "partial_failed",
          completedAt: now - 1000,
          tasks: [{ status: "done" }, { status: "error" }],
        },
      },
      {
        id: "c_owner_replied_prop",
        title: "主人已回复（lastOwnerMessageAt）",
        status: "active",
        lastOwnerMessageAt: now - 500,
        activeDispatch: {
          id: "b_owner_prop",
          title: "已跟进失败批次",
          status: "failed",
          completedAt: now - 2000,
          failed: 1,
        },
      },
      {
        id: "c_owner_replied_timeline",
        title: "主人已回复（timeline）",
        status: "active",
        activeDispatch: {
          id: "b_owner_tl",
          title: "时间线已回复批次",
          status: "partial_failed",
          completedAt: now - 5000,
          aborted: 1,
        },
        timeline: [
          { ts: now - 1000, sender: { memberId: "owner", role: "owner", label: "我" }, text: "我来看下" },
        ],
      },
      {
        id: "c_auto_title",
        title: "[定时任务] 夜间巡检",
        status: "active",
        activeDispatch: {
          id: "b_auto_fail",
          title: "定时任务子批次",
          status: "failed",
          completedAt: now - 1000,
          failed: 2,
        },
      },
      {
        id: "c_stale_batch",
        title: "超过 7 天的陈旧批次",
        status: "active",
        activeDispatch: {
          id: "b_stale",
          title: "陈旧失败批次",
          status: "failed",
          completedAt: now - DEFAULT_STALE_ERROR_TTL_MS - 1000,
          failed: 1,
        },
      },
      {
        id: "c_actionable_batch",
        title: "真正需要介入的失败批次",
        status: "active",
        members: [{ id: "m_mod", role: "moderator", status: "idle", runtime: { busy: false } }],
        activeDispatch: {
          id: "b_keep",
          title: "Wave 2 失败批次",
          status: "partial_failed",
          completedAt: now - 3000,
          tasks: [{ status: "done" }, { status: "aborted" }],
        },
      },
    ],
  });

  const snap1 = agg.buildSnapshot();
  assert.equal(snap1.counts.batch_done, 1);
  assert.equal(snap1.items.length, 1);
  assert.equal(snap1.items[0].id, "batch:c_actionable_batch:b_keep");
  assert.equal(snap1.items[0].priority, "high");
  assert.equal(snap1.items[0].meta.aborted, 1);

  // Marking chat seen at/after batch completion clears it automatically
  agg.markChatSeen("c_actionable_batch", now - 3000);
  const snap2 = agg.buildSnapshot();
  assert.equal(snap2.counts.batch_done, 0);
  assert.equal(snap2.total, 0);
});

test("mr_attention eliminates false positives during normal review and surfaces only true human-intervention states", () => {
  const now = 1_750_000_000_000;
  const agg = new InboxAggregator({
    now: () => now,
    getChats: () => [
      {
        id: "c_mr",
        title: "MR 噪音过滤验证",
        status: "active",
        members: [
          // Noise 1: Normal author review in progress with unpassed checkpoints (previously false-alarmed via cp.explicitFail)
          {
            id: "mr_normal_reviewing",
            role: "mr_review",
            label: "MR评审-正常中",
            status: "reviewing",
            mr: {
              repoName: "app",
              mrId: "101",
              autoMerge: true,
              checkpointsSummary: { allPass: false, failedCount: 2, unresolvedCount: 1 },
              updatedAt: now - 1000,
            },
          },
          // Noise 2: autoMerge=true + allPass=true + merging without error -> do not disturb
          {
            id: "mr_auto_merging",
            role: "mr_review",
            label: "MR评审-自动合入中",
            status: "merging",
            mr: {
              repoName: "app",
              mrId: "102",
              autoMerge: true,
              checkpointsSummary: { allPass: true, approvedUsers: ["Bob"] },
              updatedAt: now - 1000,
            },
          },
          // Noise 3: Author MR waiting for reviewer approval (not peer, no needsApproval flag)
          {
            id: "mr_author_waiting",
            role: "mr_review",
            label: "MR评审-等待他人评审",
            status: "waiting_approval",
            mr: {
              repoName: "app",
              mrId: "103",
              autoMerge: true,
              updatedAt: now - 1000,
            },
          },
          // Noise 4: Already merged
          {
            id: "mr_merged",
            role: "mr_review",
            label: "MR评审-已合入",
            status: "merged",
            mr: { repoName: "app", mrId: "104", checkpointsSummary: { allPass: true } },
          },
          // Actionable (a): lastError present even while merging
          {
            id: "mr_error",
            role: "mr_review",
            label: "MR评审-合入冲突",
            status: "merging",
            mr: {
              repoName: "app",
              mrId: "201",
              autoMerge: true,
              lastError: "Merge conflict in src/index.mjs",
              updatedAt: now - 2000,
            },
          },
          // Actionable (b): deepAuditMode circuit breaker
          {
            id: "mr_deep_audit",
            role: "mr_review",
            label: "MR评审-熔断",
            status: "reviewing",
            mr: {
              repoName: "app",
              mrId: "202",
              deepAuditMode: true,
              updatedAt: now - 2100,
            },
          },
          // Actionable (b): paused
          {
            id: "mr_paused",
            role: "mr_review",
            label: "MR评审-暂停",
            status: "paused",
            mr: { repoName: "app", mrId: "203", updatedAt: now - 2200 },
          },
          // Actionable (c): allPass=true + autoMerge=false (needs manual merge confirmation)
          {
            id: "mr_manual_merge",
            role: "mr_review",
            label: "MR评审-待手工合入",
            status: "reviewing",
            mr: {
              repoName: "app",
              mrId: "204",
              autoMerge: false,
              checkpointsSummary: { allPass: true, approvedUsers: ["Alice"] },
              updatedAt: now - 2300,
            },
          },
          // Actionable (c): allPass=true + ready_to_merge
          {
            id: "mr_ready_merge",
            role: "mr_review",
            label: "MR评审-可合入",
            status: "ready_to_merge",
            mr: {
              repoName: "app",
              mrId: "205",
              checkpointsSummary: { allPass: true },
              updatedAt: now - 2400,
            },
          },
          // Actionable (d): peer MR waiting_approval
          {
            id: "mr_peer_wait",
            role: "mr_review",
            mrReviewMode: "peer_review",
            label: "他人MR评审",
            status: "waiting_approval",
            peerMr: { repoName: "web", mrId: "206", title: "fix nav", updatedAt: now - 2500 },
          },
          // Actionable (d): explicit needsApproval flag
          {
            id: "mr_explicit_approval",
            role: "mr_review",
            mrReviewMode: "peer_review",
            label: "他人MR待核准",
            status: "reviewing",
            peerMr: { repoName: "web", mrId: "207", needsApproval: true, updatedAt: now - 2600 },
          },
        ],
      },
    ],
  });

  const snap = agg.buildSnapshot();
  const mrIds = snap.items.map((it) => it.meta.mrId);
  assert.equal(snap.counts.mr_attention, 7);
  assert.deepEqual(mrIds, ["201", "202", "203", "204", "205", "206", "207"]);
  assert.equal(snap.counts.member_error, 0);
});

test("automation_failed auto-clears when latest run succeeds and folds consecutive failures with consecutiveFailures count", () => {
  const base = 1_750_000_000_000;
  const agg = new InboxAggregator({
    now: () => base + 100_000,
    getChats: () => [],
    getRecentAutomationRuns: () => [
      // Task A: failed earlier, then succeeded on latest run -> must auto-clear!
      { id: "a_fail_1", taskId: "task_a", taskName: "任务A", status: "failed", error: "err1", finishedAt: base + 1000 },
      { id: "a_fail_2", taskId: "task_a", taskName: "任务A", status: "error", error: "err2", finishedAt: base + 2000 },
      { id: "a_ok_3", taskId: "task_a", taskName: "任务A", status: "success", finishedAt: base + 3000 },

      // Task B: ok at t=1000, then 3 consecutive failures (plus a currently running run at t=5000) -> fold into 1 item with consecutiveFailures=3
      { id: "b_ok_0", taskId: "task_b", taskName: "任务B", status: "completed", finishedAt: base + 1000 },
      { id: "b_fail_1", taskId: "task_b", taskName: "任务B", status: "failed", error: "err 1", finishedAt: base + 2000 },
      { id: "b_fail_2", taskId: "task_b", taskName: "任务B", status: "timeout", error: "err 2", finishedAt: base + 3000 },
      { id: "b_fail_3", taskId: "task_b", taskName: "任务B", status: "error", error: "err 3 latest", finishedAt: base + 4000 },
      { id: "b_running", taskId: "task_b", taskName: "任务B", status: "running", startedAt: base + 5000 },

      // Task C: single failure via automationId field
      {
        id: "c_fail_1",
        automationId: "task_c",
        automationName: "任务C",
        status: "failed",
        error: "boom",
        finishedAt: base + 2500,
      },

      // Task D: historical failure followed by ok: true -> auto-clear
      { id: "d_fail_1", taskId: "task_d", taskName: "任务D", status: "failed", finishedAt: base + 1000 },
      { id: "d_ok_2", taskId: "task_d", taskName: "任务D", ok: true, finishedAt: base + 4500 },
    ],
  });

  const snap = agg.buildSnapshot();
  assert.equal(snap.counts.automation_failed, 2);
  assert.equal(snap.total, 2);

  const itemB = snap.items.find((it) => it.meta.taskId === "task_b");
  assert.ok(itemB);
  assert.equal(itemB.id, "automation:b_fail_3");
  assert.equal(itemB.meta.consecutiveFailures, 3);
  assert.match(itemB.subtitle, /连续失败 3 次/);
  assert.match(itemB.subtitle, /err 3 latest/);

  const itemC = snap.items.find((it) => it.meta.automationId === "task_c");
  assert.ok(itemC);
  assert.equal(itemC.meta.consecutiveFailures, 1);
  assert.equal(itemC.subtitle, "boom");
});

test("member_error respects recovery resuming, chatSeenAt, lastOwnerMessageAt, and 7d TTL while questions/approvals never auto-decay", () => {
  const now = 1_750_000_000_000;
  const agg = new InboxAggregator({
    now: () => now,
    getChats: () => [
      {
        id: "c_resuming",
        title: "恢复中对话",
        status: "active",
        recovery: { status: "resuming" },
        members: [{ id: "m1", role: "dev", label: "研发", status: "interrupted", updatedAt: now - 1000 }],
      },
      {
        id: "c_stale",
        title: "过期报错对话",
        status: "active",
        pendingQuestions: [
          {
            id: "q_old_but_blocking",
            status: "pending",
            title: "超过 7 天但未回答的问题仍保留",
            createdAt: now - 15 * DAY_MS,
          },
        ],
        members: [
          { id: "m_old", role: "dev", label: "旧研发", status: "error", lastError: "stale err", updatedAt: now - 8 * DAY_MS },
        ],
      },
      {
        id: "c_owner_handled",
        title: "主人已发言处理",
        status: "active",
        lastOwnerMessageAt: now - 1000,
        members: [{ id: "m_err", role: "qa", label: "测试", status: "failed", updatedAt: now - 5000 }],
      },
      {
        id: "c_seen_test",
        title: "已读消退验证",
        status: "active",
        pendingQuestions: [
          { id: "q_sticky", status: "pending", title: "已读也不消退的提问", createdAt: now - 10_000 },
        ],
        members: [
          { id: "m_active_err", role: "dev", label: "研发A", status: "error", lastError: "boom", updatedAt: now - 5000 },
        ],
      },
    ],
    getPendingApprovals: () => [
      {
        id: "ap_sticky",
        status: "pending",
        chatId: "c_seen_test",
        tool: "run_command",
        command: "rm -rf build",
        risk: "critical",
        createdAt: now - 10 * DAY_MS,
      },
    ],
  });

  const beforeSeen = agg.buildSnapshot();
  assert.equal(beforeSeen.counts.member_error, 1);
  assert.equal(beforeSeen.items.find((it) => it.type === "member_error").id, "member_error:c_seen_test:m_active_err");
  assert.equal(beforeSeen.counts.pending_question, 2);
  assert.equal(beforeSeen.counts.pending_approval, 1);

  // Mark c_seen_test as seen right now -> member_error auto-decays, but pending_question & pending_approval remain!
  agg.markChatSeen("c_seen_test", now);
  const afterSeen = agg.buildSnapshot();
  assert.equal(afterSeen.counts.member_error, 0);
  assert.equal(afterSeen.counts.pending_question, 2);
  assert.equal(afterSeen.counts.pending_approval, 1);
});

test("InboxAggregator persists dismiss, undismiss, snooze, dismissMany, chatSeenAt across instances and GCs stale entries", () => {
  const tmp = makeTempStatePath("inbox-state.json");
  try {
    let fakeNow = 1_750_000_000_000;
    const makeChats = () => [
      {
        id: "c_persist",
        title: "持久化验证",
        status: "active",
        members: [
          { id: "m1", role: "dev", label: "研发1", status: "error", updatedAt: fakeNow - 2000 },
          { id: "m2", role: "dev", label: "研发2", status: "error", updatedAt: fakeNow - 1500 },
          { id: "m3", role: "qa", label: "测试3", status: "interrupted", updatedAt: fakeNow - 1000 },
        ],
      },
    ];

    const agg1 = new InboxAggregator({
      storagePath: tmp.filePath,
      now: () => fakeNow,
      getChats: makeChats,
    });

    assert.equal(agg1.buildSnapshot().total, 3);

    // Permanent dismiss m1, snooze m2 for 60s
    assert.equal(agg1.dismiss("member_error:c_persist:m1"), true);
    assert.equal(agg1.dismiss("member_error:c_persist:m2", { snoozeMs: 60_000 }), true);
    // Record a seen chat for another chat + an ancient seen chat to verify GC
    agg1.markChatSeen("c_other_fresh", fakeNow);
    agg1.markChatSeen("c_other_old", fakeNow - 31 * DAY_MS);

    const snap1 = agg1.buildSnapshot();
    assert.equal(snap1.total, 1);
    assert.equal(snap1.dismissedCount, 2);
    assert.equal(snap1.items[0].id, "member_error:c_persist:m3");

    // Verify JSON format on disk and GC of >30d chatSeenAt
    const persisted = JSON.parse(fs.readFileSync(tmp.filePath, "utf8"));
    assert.equal(persisted.version, INBOX_STATE_VERSION);
    assert.equal(persisted.dismissed["member_error:c_persist:m1"].snoozeUntil, 0);
    assert.equal(persisted.dismissed["member_error:c_persist:m2"].snoozeUntil, fakeNow + 60_000);
    assert.equal(persisted.chatSeenAt.c_other_fresh, fakeNow);
    assert.equal(persisted.chatSeenAt.c_other_old, undefined);

    // Reload in a brand new instance before snooze expires
    const agg2 = new InboxAggregator({
      storagePath: tmp.filePath,
      now: () => fakeNow,
      getChats: makeChats,
    });
    assert.equal(agg2.buildSnapshot().total, 1);
    assert.equal(agg2.getChatSeenAt("c_other_fresh"), fakeNow);

    // Advance time past snooze -> m2 automatically resurfaces!
    fakeNow += 61_000;
    const snapAfterSnooze = agg2.buildSnapshot();
    assert.equal(snapAfterSnooze.total, 2);
    assert.equal(snapAfterSnooze.dismissedCount, 1);
    assert.ok(snapAfterSnooze.items.some((it) => it.id === "member_error:c_persist:m2"));

    // Undismiss m1 -> all 3 visible again and persisted
    assert.equal(agg2.undismiss("member_error:c_persist:m1"), true);
    assert.equal(agg2.undismiss("nonexistent"), false);
    assert.equal(agg2.buildSnapshot().total, 3);

    // dismissMany in single write
    const batchRes = agg2.dismissMany([
      "member_error:c_persist:m1",
      "member_error:c_persist:m2",
      "member_error:c_persist:m1", // duplicate ignored
      "",
    ]);
    assert.equal(batchRes.dismissedCount, 2);
    assert.deepEqual(batchRes.dismissedIds, ["member_error:c_persist:m1", "member_error:c_persist:m2"]);

    // Verify third instance loads dismissMany result and clears cleanly
    const agg3 = new InboxAggregator({
      storagePath: tmp.filePath,
      now: () => fakeNow,
      getChats: makeChats,
    });
    assert.equal(agg3.buildSnapshot().total, 1);
    assert.equal(agg3.clearDismissed(), 2);
    assert.equal(agg3.buildSnapshot().total, 3);

    const diskAfterClear = JSON.parse(fs.readFileSync(tmp.filePath, "utf8"));
    assert.deepEqual(diskAfterClear.dismissed, {});
  } finally {
    tmp.cleanup();
  }
});

test("InboxAggregator computes badgeCount strictly for strong actions and preserves external dismissedSet compatibility", () => {
  const now = 1_750_000_000_000;
  const sharedDismissed = new Set();
  const agg = new InboxAggregator({
    now: () => now,
    dismissedSet: sharedDismissed,
    getChats: () => [
      {
        id: "c1",
        title: "角标计数验证",
        status: "active",
        pendingQuestions: [
          // Even if priority is explicitly 'normal', pending_question MUST count toward badgeCount
          { id: "q_norm", status: "pending", priority: "normal", title: "低优提问仍计入角标", createdAt: now - 1000 },
        ],
        members: [
          { id: "m1", role: "qa", label: "测试", status: "interrupted", updatedAt: now - 1500 },
        ],
      },
    ],
    getRecentAutomationRuns: () => [
      // Explicitly normal priority automation_failed -> included in total, excluded from badgeCount!
      {
        id: "run_norm",
        taskId: "t_norm",
        taskName: "低优巡检",
        status: "failed",
        priority: "normal",
        finishedAt: now - 500,
      },
    ],
  });

  const snap = agg.buildSnapshot();
  assert.equal(snap.total, 3);
  assert.equal(snap.badgeCount, 2); // pending_question (normal) + member_error (high); excludes normal automation_failed
  assert.deepEqual(
    snap.items.map((it) => `${it.priority}:${it.id}`),
    [
      "high:member_error:c1:m1",
      "normal:automation:run_norm",
      "normal:question:c1:q_norm",
    ],
  );
  // Verify sort rank invariant
  for (let i = 1; i < snap.items.length; i++) {
    assert.ok(INBOX_PRIORITY_RANK[snap.items[i - 1].priority] >= INBOX_PRIORITY_RANK[snap.items[i].priority]);
  }

  assert.equal(agg.dismiss("question:c1:q_norm"), true);
  assert.equal(sharedDismissed.has("question:c1:q_norm"), true);
  assert.equal(agg.buildSnapshot({ includeDismissed: true }).total, 3);
  assert.equal(agg.clearDismissed(), 1);
  assert.equal(sharedDismissed.size, 0);
});

test("InboxAggregator avoids double-counting failed MR member and deduplicates batches/approvals", () => {
  const now = 1_750_000_000_000;
  const agg = new InboxAggregator({
    now: () => now,
    getChats: () => [
      {
        id: "c_edge",
        title: "边界验证",
        status: "active",
        pendingApprovals: [{ id: "ap_dup", status: "pending", tool: "write", createdAt: now - 1000 }],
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
              updatedAt: now - 2000,
            },
          },
          {
            id: "m_peer",
            role: "mr_review",
            mrReviewMode: "peer_review",
            label: "他人MR评审",
            status: "waiting_approval",
            peerMr: { repoName: "example-web", mrId: "99", title: "fix css", updatedAt: now - 1800 },
          },
        ],
        activeDispatch: {
          id: "batch_dup",
          title: "部分失败批次",
          status: "partial_failed",
          completedAt: now - 3000,
          tasks: [{ status: "done" }, { status: "error" }],
        },
        timeline: [
          {
            ts: now - 3000,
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
    getPendingApprovals: () => [{ id: "ap_dup", status: "pending", chatId: "c_edge", tool: "write", createdAt: now - 1000 }],
  });

  const snap = agg.buildSnapshot();
  assert.equal(snap.counts.pending_approval, 1);
  assert.equal(snap.counts.mr_attention, 2);
  assert.equal(snap.counts.member_error, 0);
  assert.equal(snap.counts.batch_done, 1);
  const batchItem = snap.items.find((i) => i.type === "batch_done");
  assert.equal(batchItem.priority, "high");
  assert.equal(batchItem.meta.partialFailed, true);
});

test("InboxAggregator maps real automation-store taskId/taskName fields and degrades gracefully on provider errors", () => {
  const agg = new InboxAggregator({
    getChats: () => {
      throw new Error("boom");
    },
    getPendingApprovals: () => null,
    getRecentAutomationRuns: () => [
      {
        id: "run_1750000100_ab12",
        taskId: "auto_1750000000_cd34",
        taskName: "每日构建巡检",
        status: "failed",
        startedAt: 1_750_000_100_000,
        finishedAt: 1_750_000_120_000,
        error: "exit code 2: lint failed",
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
  assert.equal(snap.badgeCount, 2);
  assert.equal(snap.counts.automation_failed, 2);
  assert.equal(snap.items[0].id, "automation:run_1750000100_ab12");
  assert.equal(snap.items[0].meta.consecutiveFailures, 1);
  assert.equal(snap.items[1].id, "automation:auto_no_run_id_1750000110000");
});

test("inbox-panel.js handles badgeCount sync, inline approval decide, batch dismiss skipping blocking items, undo, and silent /api/inbox/seen", async () => {
  const srcPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src/ui/inbox-panel.js");
  const code = fs.readFileSync(srcPath, "utf8");

  const listeners = {};
  const hostEl = {
    innerHTML: "",
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
  };

  const nativeMessages = [];
  const sandbox = {
    window: {
      webkit: {
        messageHandlers: {
          nativeDesktop: {
            postMessage: (m) => nativeMessages.push(m),
          },
        },
      },
    },
    globalThis: {},
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  const panel = sandbox.window.WorkbenchInboxPanel;
  assert.ok(panel);

  const apiCalls = [];
  const openedChats = [];
  const countEvents = [];
  const toasts = [];

  panel.init({
    api: async (url, opts = {}) => {
      apiCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
      if (url === "/api/inbox/seen") {
        throw new Error("HTTP 404"); // simulate older backend -> must be silently tolerated
      }
      if (url === "/api/inbox/dismiss-batch") {
        return { ok: true, dismissedCount: 1, items: panel.getSnapshot().items, badgeCount: 2 };
      }
      if (url.endsWith("/undismiss")) {
        return { ok: true, items: sampleSnapshot.items, total: 3, badgeCount: 2 };
      }
      return { ok: true };
    },
    onOpenChat: (chatId) => openedChats.push(chatId),
    onCountChange: (badgeCount, snap) => countEvents.push({ badgeCount, total: snap.total }),
    showToast: (msg, isErr) => toasts.push({ msg, isErr: Boolean(isErr) }),
  });

  const sampleSnapshot = {
    items: [
      {
        id: "approval:ap_1",
        type: "pending_approval",
        priority: "critical",
        chatId: "chat_1",
        chatTitle: "核心重构",
        title: "待审批：run_command",
        ts: Date.now() - 1000,
        meta: {
          approvalId: "ap_1",
          chatId: "chat_1",
          tool: "run_command",
          risk: "high",
          command: "git reset --hard HEAD~1",
          reason: "重置工作区",
          memberLabel: "研发",
        },
      },
      {
        id: "question:chat_1:q_1",
        type: "pending_question",
        priority: "critical",
        chatId: "chat_1",
        chatTitle: "核心重构",
        title: "选择迁移方案",
        ts: Date.now() - 2000,
        meta: {
          questionId: "q_1",
          questionCount: 1,
          memberLabel: "主管理",
          questionsPreview: [{ header: "策略", question: "在线双写还是停机？", options: ["在线双写", "停机"] }],
        },
      },
      {
        id: "member_error:chat_2:m_1",
        type: "member_error",
        priority: "normal",
        chatId: "chat_2",
        chatTitle: "次要任务",
        title: "@研发 执行报错",
        subtitle: "timeout",
        ts: Date.now() - 3000,
        meta: {},
      },
    ],
    total: 3,
    badgeCount: 2,
    dismissedCount: 0,
  };

  panel.renderInto(hostEl);
  panel.handleEvent({ type: "inbox_updated", ...sampleSnapshot });

  // badgeCount sync
  assert.equal(panel.getBadgeCount(), 2);
  assert.equal(panel.getTotalCount(), 2);
  assert.equal(nativeMessages[nativeMessages.length - 1].count, 2);
  assert.equal(countEvents[countEvents.length - 1].badgeCount, 2);

  // Rendered HTML includes approval inline buttons, question preview, batch clear button, and no dismiss on blocking items
  assert.match(hostEl.innerHTML, /data-inbox-approve-decision="allow_once"/);
  assert.match(hostEl.innerHTML, /data-inbox-approve-decision="allow_session"/);
  assert.match(hostEl.innerHTML, /data-inbox-approve-decision="deny"/);
  assert.match(hostEl.innerHTML, /在线双写 \/ 停机/);
  assert.match(hostEl.innerHTML, /清空已读\/提醒/);
  assert.doesNotMatch(hostEl.innerHTML, /data-inbox-dismiss="approval:ap_1"/);
  assert.doesNotMatch(hostEl.innerHTML, /data-inbox-dismiss="question:chat_1:q_1"/);
  assert.match(hostEl.innerHTML, /data-inbox-dismiss="member_error:chat_2:m_1"/);

  // Helper to simulate clicks on delegated host listener
  const clickTarget = (attrs) => {
    let stopped = false;
    listeners.click({
      stopPropagation() {
        stopped = true;
      },
      target: {
        closest(selector) {
          for (const [k, v] of Object.entries(attrs)) {
            if (selector === `[${k}]`) {
              return { getAttribute: (name) => (name in attrs ? attrs[name] : v) };
            }
          }
          return null;
        },
      },
    });
    return stopped;
  };

  // 1. Batch dismiss skips pending_approval & pending_question
  clickTarget({ "data-inbox-dismiss-batch": "" });
  await new Promise((r) => setTimeout(r, 10));
  const batchCall = apiCalls.find((c) => c.url === "/api/inbox/dismiss-batch");
  assert.ok(batchCall);
  assert.deepEqual(batchCall.body.itemIds, ["member_error:chat_2:m_1"]);
  assert.match(hostEl.innerHTML, /data-inbox-undo/);

  // 2. Undo restores item via /undismiss
  clickTarget({ "data-inbox-undo": "" });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(apiCalls.some((c) => c.url === `/api/inbox/${encodeURIComponent("member_error:chat_2:m_1")}/undismiss`));

  // 3. Inline approval decide calls permission endpoint and stops propagation (does NOT open chat)
  const stopped = clickTarget({
    "data-inbox-approve-decision": "allow_session",
    "data-inbox-item-id": "approval:ap_1",
  });
  assert.equal(stopped, true);
  assert.equal(openedChats.length, 0);
  await new Promise((r) => setTimeout(r, 10));
  const decideCall = apiCalls.find((c) => c.url === "/api/chats/chat_1/permissions/ap_1/decide");
  assert.ok(decideCall);
  assert.deepEqual(decideCall.body, { decision: "allow_session" });
  assert.ok(!panel.getSnapshot().items.some((it) => it.id === "approval:ap_1"));

  // 4. Inline approval failure rolls back optimistic removal and restores badgeCount
  panel.handleEvent({ type: "inbox_updated", ...sampleSnapshot });
  assert.equal(panel.getBadgeCount(), 2);
  let resolveSlowDecide;
  const slowCalls = [];
  panel.init({
    api: async (url, opts = {}) => {
      slowCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
      if (url === "/api/inbox/seen") {
        throw new Error("HTTP 404");
      }
      if (url.endsWith("/decide")) {
        return await new Promise((_, reject) => {
          resolveSlowDecide = () => reject(new Error("permission expired"));
        });
      }
      return { ok: true };
    },
  });
  clickTarget({
    "data-inbox-approve-decision": "deny",
    "data-inbox-item-id": "approval:ap_1",
  });
  // Re-entry click while first request is still in-flight must be ignored
  clickTarget({
    "data-inbox-approve-decision": "allow_once",
    "data-inbox-item-id": "approval:ap_1",
  });
  assert.equal(slowCalls.filter((c) => c.url.endsWith("/decide")).length, 1);
  assert.equal(panel.getBadgeCount(), 1); // optimistically removed
  resolveSlowDecide();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(panel.getBadgeCount(), 2); // rolled back on error
  assert.ok(panel.getSnapshot().items.some((it) => it.id === "approval:ap_1"));
  assert.ok(toasts.some((t) => t.isErr && /permission expired/.test(t.msg)));

  // 5. Clicking row opens chat and fires silent /api/inbox/seen (tolerating 404 without error toast)
  const prevErrToastCount = toasts.filter((t) => t.isErr).length;
  clickTarget({ "data-inbox-open": "question:chat_1:q_1" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(openedChats, ["chat_1"]);
  assert.ok(slowCalls.some((c) => c.url === "/api/inbox/seen" && c.body.chatId === "chat_1"));
  assert.equal(toasts.filter((t) => t.isErr).length, prevErrToastCount);
});
