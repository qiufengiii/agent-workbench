import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryStore } from "../src/memory-store.mjs";
import { MemoryDistiller, extractChatDeltaForDistill } from "../src/memory-distiller.mjs";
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
      assert.ok(prompt.includes(existing.id));
      return {
        summaryNote: "提炼了 1 条高置信更新、1 条中置信候选、1 条低置信忽略",
        operations: [
          {
            action: "update",
            targetId: existing.id,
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
