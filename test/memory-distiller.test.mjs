import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryStore } from "../src/memory-store.mjs";
import {
  MEMORY_DISTILL_JSON_SCHEMA,
  MemoryDistiller,
  buildDistillPrompt,
  extractChatDeltaForDistill,
} from "../src/memory-distiller.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "workbench-memory-e2e-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleTimeline() {
  const now = Date.now();
  return [
    { id: "m1", ts: now - 6000, kind: "system", sender: { role: "system", label: "系统" }, text: "已创建协作对话，默认工作目录 /repo/example-server" },
    { id: "m2", ts: now - 5000, kind: "owner", sender: { role: "owner", label: "我" }, text: "帮我排查为什么 worktree 跑单测报错找不到依赖" },
    { id: "m3", ts: now - 4000, kind: "member", sender: { role: "dev", label: "研发" }, text: "定位到根因：detached worktree 刚创建时后台离线依赖预装还没结束就触发了 vitest" },
    { id: "m4", ts: now - 3000, kind: "owner", sender: { role: "owner", label: "我" }, text: "以后在 example-server 的 worktree 里跑单测，先等依赖预装完成，并且记住不要跑全仓测试" },
    { id: "m5", ts: now - 2000, kind: "member", sender: { role: "dev", label: "研发" }, text: "已确认修复并通过定向单测，推送使用 git push origin HEAD:fix-wt" },
    { id: "m6", ts: now - 1000, kind: "member", sender: { role: "mr_review", label: "MR评审" }, text: "example-server !510 已合入 master" },
  ];
}

test("extractChatDeltaForDistill filters noisy system messages and slices incrementally by watermark", () => {
  const chat = { id: "c1", title: "worktree 排查", timeline: makeSampleTimeline(), resources: [] };

  const first = extractChatDeltaForDistill(chat);
  assert.equal(first.meaningfulCount, 5); // m1 noisy system message skipped
  assert.equal(first.lastMsgId, "m6");
  assert.ok(!first.deltaText.includes("已创建协作对话"));
  assert.ok(first.deltaText.includes("detached worktree"));

  // Second pass with watermark at m6 finds zero new messages
  const second = extractChatDeltaForDistill(chat, { watermark: { lastDistilledMsgId: "m6" } });
  assert.equal(second.meaningfulCount, 0);
  assert.equal(second.skippedReason, "no_new_messages");

  // Force re-scans from start
  const forced = extractChatDeltaForDistill(chat, { watermark: { lastDistilledMsgId: "m6" }, force: true });
  assert.equal(forced.meaningfulCount, 5);
});

test("MemoryDistiller applies create/update/supersede operations, respects confidence gates, and advances watermark", async () => {
  const dir = makeTempDir();
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

  // Pre-seed an existing memory to test update
  const { memory: existing } = store.createMemory({
    kind: "pitfall",
    scope: "repo",
    repoKey: "example-server",
    title: "Worktree 依赖预装顺序",
    content: "需要等待预装完成",
    confidence: 0.88,
  });

  let llmCalls = 0;
  const distiller = new MemoryDistiller({
    memoryStore: store,
    config: {
      enabled: true,
      activationMode: "auto_high_confidence",
      autoApproveConfidence: 0.85,
      minCandidateConfidence: 0.65,
      minDeltaMessages: 4,
    },
    runDistillLlm: async (prompt) => {
      llmCalls++;
      // Prompt lists full compact catalog using short #N references instead of raw long IDs
      assert.ok(prompt.includes("#1"));
      assert.ok(prompt.includes(existing.title));
      return {
        summaryNote: "提炼了 1 条高置信更新、1 条中置信候选、1 条低置信忽略",
        operations: [
          {
            action: "update",
            targetRef: "#1",
            reusabilityCheck: "后续任何在 example-server worktree 跑单测的对话都会遇到预装时序问题",
            kind: "pitfall",
            scope: "repo",
            repoKey: "example-server",
            roles: ["dev", "qa"],
            title: "Worktree 跑定向单测前需确认依赖预装就绪",
            summary: "避免 detached worktree 未预装完就运行 vitest",
            trigger: "在 example-server worktree 执行单测前",
            content: "1. 等待依赖预装完成\n2. 仅跑受影响包定向单测",
            tags: ["worktree", "vitest"],
            confidence: 0.93,
            reason: "补充了定向单测约束",
          },
          {
            action: "create",
            reusabilityCheck: "任意 detached worktree 推送远端分支都需使用 HEAD:<sourceBranch>",
            kind: "workflow",
            scope: "global",
            roles: ["dev"],
            title: "Detached Worktree 推送远端分支标准命令",
            summary: "使用 HEAD:<sourceBranch> 推送",
            trigger: "在 detached worktree 推送代码时",
            content: "统一执行 git push origin HEAD:<sourceBranch>",
            tags: ["git", "worktree"],
            confidence: 0.76,
            reason: "中置信候选待审核",
          },
          {
            action: "create",
            kind: "pitfall",
            scope: "global",
            title: "低置信噪音不应入库",
            content: "噪音",
            confidence: 0.4,
            reason: "低于阈值",
          },
        ],
      };
    },
  });

  const chat = {
    id: "chat_wt",
    title: "排查 worktree 单测",
    defaultCwd: "/workspace/example-server",
    timeline: makeSampleTimeline(),
    members: [{ id: "m_dev", role: "dev", label: "研发" }],
    resources: [],
  };

  const out = await distiller.distillChat(chat, { reason: "archive" });
  assert.equal(out.ok, true);
  assert.equal(out.skipped, false);
  assert.equal(llmCalls, 1);
  assert.equal(out.updated.length, 1);
  assert.equal(out.created.length, 1);
  assert.equal(out.skippedOps, 1);

  // Updated memory kept active and bumped to v2
  const updatedMem = store.getMemory(existing.id);
  assert.equal(updatedMem.version, 2);
  assert.equal(updatedMem.status, "active");

  // Medium confidence created memory landed in pending queue
  assert.equal(out.created[0].status, "pending");
  assert.equal(store.getStats().pending, 1);

  // Running again without new messages is skipped by watermark
  const out2 = await distiller.distillChat(chat, { reason: "archive" });
  assert.equal(out2.skipped, true);
  assert.equal(llmCalls, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("CollabChatManager primes members with retrieved memories and handles save/search/read/flag_memory actions", async () => {
  const dir = makeTempDir();
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
  const { memory: seeded } = store.createMemory({
    kind: "workflow",
    scope: "repo",
    repoKey: "demo-repo",
    roles: ["all"],
    title: "Demo 仓库发布前检查清单",
    trigger: "修改 demo-repo 接口或准备提测时",
    content: "1. 运行 npm test\n2. 验证健康检查端点",
    tags: ["demo-repo", "检查"],
    confidence: 0.94,
  });

  const capturedPrompts = [];
  let turnNo = 0;
  const fakeSessionFactory = () => ({
    alive: true,
    ready: true,
    conversationId: "conv_mem_1",
    async sendTurn(prompt) {
      capturedPrompts.push(prompt);
      turnNo++;
      if (turnNo === 1) {
        return {
          conversation_id: "conv_mem_1",
          response: [
            "已收到并沉淀一条新经验，同时标记旧记忆待审。",
            "```group-actions",
            JSON.stringify([
              {
                type: "save_memory",
                kind: "pitfall",
                scope: "repo",
                repoKey: "demo-repo",
                title: "避免在 CI 中缓存临时构建目录",
                summary: "会导致脏产物残留",
                trigger: "配置 demo-repo 构建缓存时",
                content: "不要缓存 .tmp-build 目录",
                tags: ["ci", "cache"],
              },
              {
                type: "flag_memory",
                memoryId: seeded.id,
                reason: "健康检查端点已改为 /api/healthz",
              },
            ]),
            "```",
          ].join("\n"),
        };
      }
      return { conversation_id: "conv_mem_1", response: "继续处理完成" };
    },
    close() {},
    async closeAndWait() {},
  });

  const manager = new CollabChatManager({
    rootDir: dir,
    statePath: path.join(dir, "state", "chats.json"),
    memoryStore: store,
    memoryConfig: { enabled: true },
    sessionFactory: fakeSessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  const chat = manager.createChat({
    title: "Demo 仓库接口检查",
    defaultCwd: path.join(dir, "demo-repo"),
  });

  await manager.sendOwnerMessage(chat.id, "帮我做一下 demo-repo 接口发布前检查");

  // Wait briefly for queued turn execution
  for (let i = 0; i < 40 && turnNo < 1; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(turnNo >= 1);

  // 1. Prime prompt included seeded memory
  assert.ok(capturedPrompts[0].includes("长期经验记忆"));
  assert.ok(capturedPrompts[0].includes(seeded.title));

  // 2. Chat recorded injectedMemories and store incremented hitCount
  const updatedChat = manager.getChat(chat.id);
  assert.equal(updatedChat.injectedMemories.length, 1);
  assert.equal(updatedChat.injectedMemories[0].id, seeded.id);
  assert.equal(store.getMemory(seeded.id).hitCount, 1);

  // 3. save_memory created new active card, flag_memory downgraded seeded to pending
  assert.equal(store.getMemory(seeded.id).status, "pending");
  assert.equal(store.getMemory(seeded.id).lastFlagReason, "健康检查端点已改为 /api/healthz");
  const allActive = store.listMemories({ status: "active" }).items;
  assert.equal(allActive.length, 1);
  assert.equal(allActive[0].title, "避免在 CI 中缓存临时构建目录");

  await manager.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("AdminServer exposes full /api/memories CRUD, manual chat distillation, and Antigravity export", async () => {
  const dir = makeTempDir();
  const fakeHome = path.join(dir, "home");
  fs.mkdirSync(fakeHome, { recursive: true });
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      allowAllSessions: false,
      dryRun: true,
      stateFile: "state/sessions.json",
      auditLogPath: "state/audit.jsonl",
      memory: { enabled: true, storageDir: "state/memories" },
    }),
    "utf8",
  );

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    homeDir: fakeHome,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    notifyMacOs: false,
    logger: { log() {}, warn() {}, error() {} },
    runDistillLlm: async () => ({
      summaryNote: "手动提炼完成",
      operations: [
        {
          action: "create",
          kind: "workflow",
          scope: "global",
          roles: ["all"],
          title: "自动化接口回归 SOP",
          summary: "先跑单测再查日志",
          trigger: "完成后端接口改造后",
          content: "1. 跑定向测试\n2. 验证 SSE 推送",
          tags: ["sop", "api"],
          confidence: 0.92,
          reason: "高价值通用流程",
        },
      ],
    }),
  });

  const info = await admin.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    // 1. Create memory via REST
    const createRes = await fetch(`${baseUrl}/api/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "preference",
        scope: "global",
        title: "回复保持简洁",
        content: "结论先行，不写冗长铺垫",
        tags: ["style"],
      }),
    }).then((r) => r.json());
    assert.equal(createRes.ok, true);
    const createdId = createRes.memory.id;

    // 2. List & Patch
    const patchRes = await fetch(`${baseUrl}/api/memories/${encodeURIComponent(createdId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pinned: true }),
    }).then((r) => r.json());
    assert.equal(patchRes.memory.pinned, true);

    // 3. Create a chat with timeline messages and manually trigger distillation
    const chat = admin.collabChats.createChat({ title: "API 回归验证" });
    const rawChat = admin.collabChats.getRawChat(chat.id);
    rawChat.timeline.push(...makeSampleTimeline());

    const distillRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/distill-memory`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: false }),
    }).then((r) => r.json());
    assert.equal(distillRes.ok, true);
    assert.equal(distillRes.created.length, 1);
    const wfId = distillRes.created[0].id;

    // 4. Preview & Execute Antigravity Skill export
    const exportPreview = await fetch(`${baseUrl}/api/memories/${encodeURIComponent(wfId)}/export-agy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "skill", targetScope: "global", dryRun: true }),
    }).then((r) => r.json());
    assert.equal(exportPreview.ok, true);
    assert.equal(exportPreview.dryRun, true);
    assert.equal(fs.existsSync(exportPreview.targetPath), false);

    const exportReal = await fetch(`${baseUrl}/api/memories/${encodeURIComponent(wfId)}/export-agy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "skill", targetScope: "global", dryRun: false }),
    }).then((r) => r.json());
    assert.equal(exportReal.ok, true);
    assert.equal(fs.existsSync(exportReal.targetPath), true);

    // 5. Check distill logs & status
    const logsRes = await fetch(`${baseUrl}/api/memories/distill-logs`).then((r) => r.json());
    assert.equal(logsRes.ok, true);
    assert.equal(logsRes.logs.length, 1);

    const statusRes = await fetch(`${baseUrl}/api/status`).then((r) => r.json());
    assert.equal(statusRes.status.memory.stats.active, 2);

    // 6. Delete memory
    const delRes = await fetch(`${baseUrl}/api/memories/${encodeURIComponent(createdId)}`, {
      method: "DELETE",
    }).then((r) => r.json());
    assert.equal(delRes.ok, true);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractChatDeltaForDistill does not let resources bypass minDeltaMessages and filters low-info short replies", async () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    let llmCalls = 0;
    const distiller = new MemoryDistiller({
      memoryStore: store,
      config: { enabled: true, minDeltaMessages: 8 },
      runDistillLlm: async () => {
        llmCalls++;
        return { summaryNote: "", operations: [] };
      },
    });

    const now = Date.now();
    const chatWithResourcesAndFiller = {
      id: "chat_res_leak",
      title: "排查小改动",
      timeline: [
        { id: "m1", ts: now - 8000, kind: "owner", sender: { role: "owner", label: "我" }, text: "帮我看一下接口超时原因" },
        { id: "m2", ts: now - 7000, kind: "member", sender: { role: "dev", label: "研发" }, text: "查到了，是上游网关默认 5s 超时" },
        { id: "m3", ts: now - 6000, kind: "owner", sender: { role: "owner", label: "我" }, text: "收到" },
        { id: "m4", ts: now - 5000, kind: "owner", sender: { role: "owner", label: "我" }, text: "好的" },
        { id: "m5", ts: now - 4000, kind: "owner", sender: { role: "owner", label: "我" }, text: "OK" },
        { id: "m6", ts: now - 3000, kind: "owner", sender: { role: "owner", label: "我" }, text: "继续" },
        { id: "m7", ts: now - 2000, kind: "owner", sender: { role: "owner", label: "我" }, text: "谢谢！" },
        { id: "m8", ts: now - 1000, kind: "owner", sender: { role: "owner", label: "我" }, text: "确认" },
      ],
      resources: [
        { id: "r1", kind: "doc", title: "分析报告", summary: "超时分析", status: "info" },
        { id: "r2", kind: "test", title: "回归测试", summary: "通过", status: "passed" },
      ],
    };

    const delta = extractChatDeltaForDistill(chatWithResourcesAndFiller);
    // resources.length > 0 must NOT set hasMilestoneSignal = true
    assert.equal(delta.hasMilestoneSignal, false);
    // 6 low-info acks filtered out -> only 2 substantive messages counted
    assert.equal(delta.meaningfulCount, 2);

    const out = await distiller.distillChat(chatWithResourcesAndFiller, { reason: "idle_sweep" });
    assert.equal(out.skipped, true);
    assert.ok(out.reason.startsWith("below_min_delta"));
    assert.equal(llmCalls, 0);

    // Very short 2-message explicit preference chat still retains count=2 for manual distill
    const shortChat = {
      id: "chat_short_manual",
      title: "偏好交代",
      timeline: [
        { id: "s1", ts: now - 2000, kind: "owner", sender: { role: "owner", label: "我" }, text: "以后所有列表一律采用极简单色桌面风" },
        { id: "s2", ts: now - 1000, kind: "member", sender: { role: "dev", label: "研发" }, text: "好的" },
      ],
      resources: [],
    };
    const shortDelta = extractChatDeltaForDistill(shortChat);
    assert.equal(shortDelta.meaningfulCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MemoryDistiller skips [定时任务] chats without owner messages and advances watermark", async () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    let llmCalls = 0;
    const distiller = new MemoryDistiller({
      memoryStore: store,
      config: { enabled: true, minDeltaMessages: 4 },
      runDistillLlm: async () => {
        llmCalls++;
        return { summaryNote: "manual ok", operations: [] };
      },
    });

    const now = Date.now();
    const autoChat = {
      id: "chat_cron_1",
      title: "[定时任务] 每日依赖安全巡检",
      timeline: Array.from({ length: 10 }, (_, idx) => ({
        id: `c_${idx + 1}`,
        ts: now - (10 - idx) * 1000,
        kind: "member",
        sender: { role: "dev", label: "巡检员" },
        text: `第 ${idx + 1} 步：扫描依赖树并输出巡检摘要，未发现高危漏洞`,
      })),
      resources: [],
    };

    const autoOut = await distiller.distillChat(autoChat, { reason: "archive" });
    assert.equal(autoOut.ok, true);
    assert.equal(autoOut.skipped, true);
    assert.equal(autoOut.reason, "automated_task_without_owner");
    assert.equal(llmCalls, 0);
    // Watermark advanced to tail message
    assert.equal(store.getWatermark(autoChat.id)?.lastDistilledMsgId, "c_10");

    // Manual trigger still allowed with force: true
    const manualOut = await distiller.distillChat(autoChat, { reason: "manual", force: true });
    assert.equal(manualOut.ok, true);
    assert.equal(manualOut.skipped, false);
    assert.equal(llmCalls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MemoryDistiller enforces MAX_OPERATIONS_PER_PASS=2, update patch safety, tag preservation, and create lexical dedupe", async () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

    // Seed 12 memories (mix of active/pending, global/repo) so full catalog (>8!) is verified
    const { memory: existing } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "UI 严禁 AI 模板风，须极简克制单色桌面风",
      summary: "禁止彩色粗竖条、厚边框大卡片与花哨药丸徽章",
      trigger: "新增或重构任意 UI 面板、列表、卡片时",
      content:
        "1. 严禁左侧彩色粗竖条与彩色外框\n2. 严禁厚边框大卡片和刺眼纯白大按钮\n3. 采用无边框表面色阶与紧凑 Flat List，浅深双主题实屏核对",
      tags: ["ui", "monochrome", "design"],
      pinned: true,
      confidence: 0.96,
    });
    for (let i = 0; i < 10; i++) {
      store.createMemory({
        kind: "pitfall",
        scope: "repo",
        repoKey: "example-server",
        title: `仓库常规避坑条目 ${i + 1}`,
        summary: `说明第 ${i + 1} 个完全不同的模块边界与启动顺序`,
        content: `独立正文内容编号 ${i + 1}，覆盖具体服务模块 ${i + 1}`,
        status: i % 2 === 0 ? "active" : "pending",
        confidence: 0.85,
      });
    }

    let capturedPrompt = "";
    const distiller = new MemoryDistiller({
      memoryStore: store,
      config: { enabled: true, minDeltaMessages: 4, autoApproveConfidence: 0.85 },
      runDistillLlm: async (prompt) => {
        capturedPrompt = prompt;
        return {
          summaryNote: "测试双保险与去重",
          operations: [
            // 1. Destructive incremental patch + empty tags -> must merge safely & preserve tags!
            {
              action: "update",
              targetRef: "#1",
              kind: "preference",
              scope: "global",
              title: "补充：深色模式语义色",
              summary: "补充：深色模式错误态保留红底",
              content: "补充：深色模式中性灰规则不得覆盖错误态红底",
              tags: [],
              confidence: 0.94,
              reason: "增量补充测试",
            },
            // 2. Duplicate create (near-identical to existing #1) -> must be blocked by lexical dedupe!
            {
              action: "create",
              kind: "preference",
              scope: "global",
              title: "UI 严禁 AI 模板风，坚持极简克制单色桌面风",
              summary: "禁止彩色粗竖条、厚边框大卡片与花哨药丸徽章",
              content: "不要使用左侧彩色竖条和厚边框卡片",
              tags: ["ui"],
              confidence: 0.95,
              reason: "重复条目应被代码层拦截",
            },
            // 3. Valid distinct create (2nd applied op -> hits MAX_OPERATIONS_PER_PASS=2)
            {
              action: "create",
              kind: "workflow",
              scope: "repo",
              repoKey: "example-server",
              title: "PostgreSQL 连接池泄漏定位与压测复现流程",
              summary: "开启慢查询与 pg_stat_activity 采样定位未释放事务",
              trigger: "服务出现数据库连接耗尽告警时",
              content: "1. 查询 pg_stat_activity 找 idle in transaction\n2. 核对连接归还路径与超时配置",
              tags: ["postgres", "pool"],
              confidence: 0.92,
              reason: "高价值可复用排障流程",
            },
            // 4. 3rd valid op -> must be skipped by MAX_OPERATIONS_PER_PASS=2 cap!
            {
              action: "create",
              kind: "pitfall",
              scope: "global",
              title: "Redis 集群热点 Key 击穿与本地缓存防雪崩约定",
              summary: "为热点配置增加随机抖动 TTL 与单飞回源锁",
              trigger: "配置高并发热点缓存时",
              content: "统一使用 singleflight 合并回源并在 TTL 上叠加 10%~20% 随机抖动",
              tags: ["redis", "cache"],
              confidence: 0.93,
              reason: "超出单轮上限 2 条应被截断",
            },
          ],
        };
      },
    });

    const chat = {
      id: "chat_guards",
      title: "UI 规范与数据库排查",
      defaultCwd: "/workspace/example-server",
      timeline: makeSampleTimeline(),
      members: [{ id: "m_dev", role: "dev", label: "研发" }],
      resources: [],
    };

    const out = await distiller.distillChat(chat, { reason: "manual" });
    assert.equal(out.ok, true);
    // Full catalog exposed > 8 items (#1 through #11)
    assert.ok(capturedPrompt.includes("#11"));
    assert.ok(capturedPrompt.includes("reusabilityCheck"));
    assert.ok(capturedPrompt.includes("严禁输出「补充："));

    // Only 2 operations applied total (1 update + 1 distinct create); duplicate create & 3rd op skipped
    assert.equal(out.updated.length, 1);
    assert.equal(out.created.length, 1);
    assert.equal(out.skippedOps, 2);
    assert.equal(out.created[0].title, "PostgreSQL 连接池泄漏定位与压测复现流程");

    // Verify update guard preserved existing content, title, and tags while appending supplement
    const afterExisting = store.getMemory(existing.id);
    assert.equal(afterExisting.title, "UI 严禁 AI 模板风，须极简克制单色桌面风");
    assert.ok(afterExisting.content.includes("严禁左侧彩色粗竖条"));
    assert.ok(afterExisting.content.includes("深色模式中性灰规则不得覆盖错误态红底"));
    assert.deepEqual(afterExisting.tags, ["ui", "monochrome", "design"]);

    // Verify JSON schema reflects maxItems=2, targetRef, and reusabilityCheck
    const schemaObj = JSON.parse(MEMORY_DISTILL_JSON_SCHEMA);
    assert.equal(schemaObj.properties.operations.maxItems, 2);
    assert.ok(schemaObj.properties.operations.items.properties.targetRef);
    assert.ok(schemaObj.properties.operations.items.properties.reusabilityCheck);

    // Verify buildDistillPrompt includes anti-noise rules & scope accuracy rule
    const promptPreview = buildDistillPrompt({ chat, repoKey: "example-server", deltaText: "测试正文", existingMemories: [] });
    assert.ok(promptPreview.includes("4 条硬拒绝红线"));
    assert.ok(promptPreview.includes("勿盲从对话创建目录"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
