import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryStore } from "../src/memory-store.mjs";
import {
  analyzeMemoryHygiene,
  applyMemoryHygieneProposals,
  listMemoryBackups,
  rollbackMemoryBackup,
} from "../src/memory-hygiene.mjs";

function makeTempDir(prefix = "workbench-memory-hygiene-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("analyzeMemoryHygiene heuristically detects duplicate merges, scope fixes, noise archives, and quality pending approvals", async () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({
      rootDir: dir,
      storageDir: "state/memories",
      repoMap: {
        "example-server": path.join(dir, "example-server"),
        "example-hub": path.join(dir, "example-hub"),
      },
    });

    // 1. Duplicate cluster (same repo, pinned on one, different tags/antiPatterns)
    const { memory: dup1 } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "UI 严禁 AI 模板风，须极简克制单色桌面风",
      summary: "禁止左侧彩色粗竖条、厚边框大卡片与花哨彩色药丸，坚持极简单色桌面风",
      trigger: "修改或新增任意界面面板、卡片、列表时",
      content: "1. 严禁左侧彩色粗竖条和厚边框大卡片\n2. 优先采用表面色阶与紧凑 Flat List",
      antiPatterns: ["不要给列表项加左侧彩色竖条"],
      tags: ["ui", "monochrome"],
      pinned: true,
      confidence: 0.95,
    });
    const { memory: dup2 } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "UI 严禁 AI 模板风：坚持极简克制单色桌面质感",
      summary: "禁止彩色粗竖条、厚边框大卡片与花哨彩色药丸，采用极简单色桌面风",
      trigger: "开发新页面或重构组件样式时",
      content: "1. 严禁左侧彩色粗竖条和厚边框大卡片\n2. 浅色与深色双主题都要检查语义色对比度",
      antiPatterns: ["不要在侧边栏放鲜红实心计数球"],
      tags: ["ui", "dark-mode"],
      pinned: false,
      confidence: 0.88,
    });

    // 2. Cross-repo misclassified memory (marked example-hub, content/tags clearly about example-server)
    const { memory: wrongScope } = store.createMemory({
      kind: "repo_knowledge",
      scope: "repo",
      repoKey: "example-hub",
      title: "example-server 本地开发容器端口冲突约定",
      summary: "启动 example-server 隔离容器时使用随机空闲端口",
      content: "在 example-server 中运行集成校验时，必须传入独立端口环境变量避免与默认守护进程冲突。",
      tags: ["example-server", "port"],
      confidence: 0.9,
    });

    // 3. Flagged outdated memory -> archive
    const { memory: flaggedMem } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "旧版构建脚手架缓存清理脚本",
      summary: "构建前手动清理 .old-cache 目录",
      content: "运行旧版脚本前需要删除 .old-cache 避免产物错乱",
      confidence: 0.86,
    });
    store.flagMemory(flaggedMem.id, { reason: "旧脚手架已彻底废弃" });

    // 4. Auto-distilled one-off CSS pixel & PR checklist noise -> archive
    const { memory: noisyAuto } = store.createMemory(
      {
        kind: "repo_knowledge",
        scope: "repo",
        repoKey: "example-server",
        title: "MR !408 HeaderBar 组件 props 边界与样式微调",
        summary: "本次需求新增字段 unreadCount，调整 padding: 12px 和 border-radius: 6px",
        content: "本轮修复 MR !408 评审 checklist：组件 HeaderBar 新增字段 unreadCount，padding: 12px，font-size: 13px，单测 18 个全部通过",
        tags: ["css", "header"],
        confidence: 0.82,
      },
      { sourceType: "auto_distill" },
    );

    // 5. Pinned memory even with PR-like text must NEVER be auto-proposed for archive
    const { memory: pinnedSafe } = store.createMemory(
      {
        kind: "workflow",
        scope: "global",
        title: "安全发布前必须执行回滚演练（置顶）",
        summary: "发版前在预发验证回滚链路",
        content: "1. 备份当前版本快照\n2. 验证一键回滚脚本耗时小于 30 秒\n3. 核对数据兼容性",
        pinned: true,
        confidence: 0.96,
      },
      { sourceType: "auto_distill" },
    );

    // 6. Clean ultra-high-confidence pending workflow (>= 0.90) -> approve (opt-in, defaultSelected: false)
    const { memory: goodPending } = store.createMemory(
      {
        kind: "workflow",
        scope: "global",
        title: "Detached Worktree 推送远端分支标准流程",
        summary: "在无分支名 worktree 中推送代码避免覆盖他人提交",
        trigger: "需要在 detached worktree 推送提交到远端分支时",
        content: "1. 先执行 git status 核对变更文件范围\n2. 使用 git push origin HEAD:<sourceBranch> 推送\n3. 严禁使用 --force 覆盖远端分支",
        tags: ["git", "worktree"],
        status: "pending",
        confidence: 0.92,
      },
      { sourceType: "auto_distill" },
    );

    // 6b. Ordinary auto_distill pending pitfall (0.82) -> must NOT auto-propose approve
    const { memory: ordinaryPending } = store.createMemory(
      {
        kind: "pitfall",
        scope: "repo",
        repoKey: "example-server",
        title: "本地代理超时排查注意检查 DNS 解析耗时",
        summary: "内网请求偶发超时优先排查本地 DNS 缓存与代理链",
        trigger: "本地调试外网请求超时时",
        content: "先用 curl -w 测 DNS 与建连耗时，再决定是否切换代理出口。",
        tags: ["network", "dns"],
        status: "pending",
        confidence: 0.82,
      },
      { sourceType: "auto_distill" },
    );

    // 7. Clean unrelated active memory -> keep
    const { memory: keepMem } = store.createMemory(
      {
        kind: "pitfall",
        scope: "repo",
        repoKey: "example-server",
        title: "数据库连接池耗尽与未提交事务排查根因",
        summary: "事务异常分支忘记 release 连接导致连接池耗尽",
        trigger: "服务报数据库 acquire timeout 时",
        content: "任何手动获取的数据库连接必须在 finally 块中释放，避免异常路径泄漏连接导致雪崩。",
        tags: ["database", "pool"],
        confidence: 0.93,
      },
      { sourceType: "auto_distill" },
    );

    const report = await analyzeMemoryHygiene(store, {
      useLlm: false,
      repoMap: {
        "example-server": path.join(dir, "example-server"),
        "example-hub": path.join(dir, "example-hub"),
      },
    });

    assert.equal(report.ok, true);
    assert.equal(report.mode, "heuristic");
    assert.equal(report.totalScanned, 9);
    assert.equal(report.latestBackup, null);

    // Check merge proposal
    const mergeProps = report.proposals.filter((p) => p.type === "merge");
    assert.equal(mergeProps.length, 1);
    assert.deepEqual([...mergeProps[0].targetIds].sort(), [dup1.id, dup2.id].sort());
    assert.equal(mergeProps[0].mergedDraft.pinned, true);
    assert.equal(mergeProps[0].mergedDraft.confidence, 0.95);
    assert.ok(mergeProps[0].mergedDraft.tags.includes("monochrome"));
    assert.ok(mergeProps[0].mergedDraft.tags.includes("dark-mode"));
    assert.equal(mergeProps[0].mergedDraft.antiPatterns.length, 2);
    assert.ok(mergeProps[0].mergedDraft.content.includes("双主题"));

    // Check fix_scope proposal
    const scopeProps = report.proposals.filter((p) => p.type === "fix_scope");
    assert.equal(scopeProps.length, 1);
    assert.deepEqual(scopeProps[0].targetIds, [wrongScope.id]);
    assert.equal(scopeProps[0].suggestedScope, "repo");
    assert.equal(scopeProps[0].suggestedRepoKey, "example-server");

    // Check archive proposals (flagged + noisyAuto, NOT pinnedSafe or keepMem)
    const archiveProps = report.proposals.filter((p) => p.type === "archive");
    const archivedTargets = archiveProps.flatMap((p) => p.targetIds).sort();
    assert.deepEqual(archivedTargets, [flaggedMem.id, noisyAuto.id].sort());
    assert.ok(!archivedTargets.includes(pinnedSafe.id));
    assert.ok(!archivedTargets.includes(keepMem.id));

    // Check approve proposal (only ultra-high-value workflow, ALWAYS defaultSelected: false; ordinary pending skipped)
    const approveProps = report.proposals.filter((p) => p.type === "approve");
    assert.equal(approveProps.length, 1);
    assert.deepEqual(approveProps[0].targetIds, [goodPending.id]);
    assert.equal(approveProps[0].defaultSelected, false);
    assert.ok(!approveProps.some((p) => p.targetIds.includes(ordinaryPending.id)));

    // Check summary counts (3 kept: pinnedSafe + keepMem + ordinaryPending)
    assert.deepEqual(report.summary, {
      merge: 1,
      archive: 2,
      fix_scope: 1,
      approve: 1,
      keep: 3,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("analyzeMemoryHygiene supports hybrid LLM mode and gracefully falls back to heuristic on LLM failure", async () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    const { memory: m1 } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "接口回归验证流程 A",
      summary: "先跑定向单测再查错误日志",
      content: "1. 运行定向单测\n2. 核对服务端日志",
      tags: ["qa"],
      confidence: 0.9,
    });
    const { memory: m2 } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "接口回归验证流程 B",
      summary: "先跑定向单测再查错误日志并检查网络状态",
      content: "1. 运行定向单测\n2. 检查 4xx/5xx 响应",
      tags: ["api"],
      confidence: 0.85,
    });
    const { memory: pinnedItem } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "核心置顶规范",
      content: "不可被 LLM 自动建议归档的置顶规范",
      pinned: true,
      confidence: 0.98,
    });

    // Hybrid mode with injected runLlm resolves #N targetRefs & ignores archive on pinned item
    const hybrid = await analyzeMemoryHygiene(store, {
      useLlm: true,
      runLlm: async (prompt) => {
        assert.ok(prompt.includes("#1"));
        assert.ok(prompt.includes("#2"));
        assert.ok(prompt.includes("#3"));
        return {
          proposals: [
            {
              type: "merge",
              targetRefs: ["#2", "#3"],
              reason: "两条接口回归验证流程高度重复，已精炼融合",
              confidence: 0.94,
              mergedDraft: {
                kind: "workflow",
                scope: "global",
                title: "统一接口回归验证标准流程",
                summary: "定向单测 + 服务端日志 + 网络错误三步校验",
                content: "1. 运行受影响模块定向单测\n2. 核对服务端错误日志\n3. 检查接口 4xx/5xx 异常响应",
                tags: ["qa", "api"],
                confidence: 0.94,
              },
            },
            {
              // Attempt to archive pinned item (#1 because pinned sorts first in index!) -> must be rejected
              type: "archive",
              targetRefs: ["#1"],
              reason: "误判置顶项",
            },
          ],
        };
      },
    });

    assert.equal(hybrid.ok, true);
    assert.equal(hybrid.mode, "hybrid");
    const mergeProp = hybrid.proposals.find((p) => p.type === "merge");
    assert.ok(mergeProp);
    assert.equal(mergeProp.source, "llm");
    assert.equal(mergeProp.mergedDraft.title, "统一接口回归验证标准流程");
    assert.deepEqual([...mergeProp.targetIds].sort(), [m1.id, m2.id].sort());
    assert.ok(!hybrid.proposals.some((p) => p.type === "archive" && p.targetIds.includes(pinnedItem.id)));

    // LLM failure degrades gracefully to heuristic without throwing
    const fallback = await analyzeMemoryHygiene(store, {
      useLlm: true,
      runLlm: async () => {
        throw new Error("simulated LLM timeout");
      },
    });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.mode, "heuristic");
    assert.ok(fallback.proposals.some((p) => p.type === "merge"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("applyMemoryHygieneProposals backs up atomically, applies all proposal types, and rollbackMemoryBackup restores safely", async () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({
      rootDir: dir,
      storageDir: "state/memories",
      repoMap: {
        "example-server": path.join(dir, "example-server"),
        "example-hub": path.join(dir, "example-hub"),
      },
    });
    store.setWatermark("chat_persist_wm", { lastDistilledMsgId: "msg_77", lastMeaningfulCount: 10 });

    const { memory: dupA } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "回复简洁原则 A",
      summary: "结论先行，拒绝冗余铺垫",
      content: "先输出结论与改动清单",
      tags: ["style"],
      pinned: true,
      confidence: 0.94,
    });
    const { memory: dupB } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "回复简洁原则 B",
      summary: "结论先行，拒绝冗余铺垫与重复复述",
      content: "先输出结论与改动清单，不重复复述 artifact 全文",
      tags: ["concise"],
      confidence: 0.88,
    });
    const { memory: toArchive } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "过期临时方案",
      content: "临时规避方案已失效",
      pinned: true,
      confidence: 0.8,
    });
    const { memory: toFixScope } = store.createMemory({
      kind: "repo_knowledge",
      scope: "repo",
      repoKey: "example-hub",
      title: "example-server 镜像构建约定",
      content: "在 example-server 中构建镜像前须验证源站校验和",
      tags: ["example-server"],
      confidence: 0.9,
    });
    const { memory: toApprove } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "高质量待审工作流",
      content: "1. 准备独立工作树\n2. 跑受影响定向单测\n3. 自审 diff 后推送",
      status: "pending",
      confidence: 0.88,
    });
    store.flagMemory(toApprove.id, { reason: "曾经误报" });

    const applyRes = applyMemoryHygieneProposals(store, [
      {
        type: "merge",
        targetIds: [dupA.id, dupB.id],
        primaryId: dupA.id,
        mergedDraft: {
          kind: "preference",
          scope: "global",
          title: "回复简洁规范（合并版）",
          summary: "结论先行，不写冗余铺垫",
          content: "1. 先输出结论与改动清单\n2. 不重复复述 artifact 全文",
          tags: ["style", "concise"],
          pinned: true,
          confidence: 0.94,
        },
      },
      {
        type: "archive",
        targetIds: [toArchive.id],
        reason: "已过期",
      },
      {
        type: "fix_scope",
        targetIds: [toFixScope.id],
        suggestedScope: "repo",
        suggestedRepoKey: "example-server",
      },
      {
        type: "approve",
        targetIds: [toApprove.id],
      },
    ]);

    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.appliedCount, 4);
    assert.ok(applyRes.backupId.startsWith("hygiene_"));
    assert.equal(fs.existsSync(applyRes.backupPath), true);

    // Verify mutations applied accurately
    const mergedPrimary = store.getMemory(dupA.id);
    assert.equal(mergedPrimary.status, "active");
    assert.equal(mergedPrimary.pinned, true);
    assert.equal(mergedPrimary.title, "回复简洁规范（合并版）");
    assert.deepEqual(mergedPrimary.tags, ["style", "concise"]);

    const supersededDup = store.getMemory(dupB.id);
    assert.equal(supersededDup.status, "superseded");
    assert.equal(supersededDup.supersededBy, dupA.id);
    assert.equal(supersededDup.pinned, false);

    const archivedItem = store.getMemory(toArchive.id);
    assert.equal(archivedItem.status, "archived");
    assert.equal(archivedItem.pinned, false);

    const fixedScopeItem = store.getMemory(toFixScope.id);
    assert.equal(fixedScopeItem.scope, "repo");
    assert.equal(fixedScopeItem.repoKey, "example-server");

    const approvedItem = store.getMemory(toApprove.id);
    assert.equal(approvedItem.status, "active");
    assert.equal(approvedItem.flagCount, 0);
    assert.equal(approvedItem.lastFlagReason, "");

    // Verify listMemoryBackups & latestBackup in subsequent analyzeMemoryHygiene
    const backups = listMemoryBackups(store);
    assert.equal(backups.length, 1);
    assert.equal(backups[0].backupId, applyRes.backupId);
    assert.equal(backups[0].itemCount, 5);

    const postReport = await analyzeMemoryHygiene(store);
    assert.equal(postReport.latestBackup?.backupId, applyRes.backupId);

    // Security: path traversal and invalid backupIds must be rejected
    assert.throws(() => rollbackMemoryBackup(store, "../index"), /Invalid backupId/);
    assert.throws(() => rollbackMemoryBackup(store, "subdir/hygiene_1"), /Invalid backupId/);
    assert.throws(() => rollbackMemoryBackup(store, "hygiene_1\\..\\evil"), /Invalid backupId/);
    assert.throws(() => rollbackMemoryBackup(store, ""), /Invalid backupId/);
    assert.throws(() => rollbackMemoryBackup(store, "hygiene_9999999999999_ffffff"), /not found/i);

    // Roll back to pre-hygiene snapshot
    const rbRes = rollbackMemoryBackup(store, applyRes.backupId);
    assert.equal(rbRes.ok, true);
    assert.equal(rbRes.restoredCount, 5);

    // Verify full state restored both in-memory and after cold reload
    const reloaded = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    reloaded.load();
    assert.equal(reloaded.getMemory(dupA.id).title, "回复简洁原则 A");
    assert.equal(reloaded.getMemory(dupB.id).status, "active");
    assert.equal(reloaded.getMemory(dupB.id).supersededBy, "");
    assert.equal(reloaded.getMemory(toArchive.id).status, "active");
    assert.equal(reloaded.getMemory(toArchive.id).pinned, true);
    assert.equal(reloaded.getMemory(toFixScope.id).repoKey, "example-hub");
    assert.equal(reloaded.getMemory(toApprove.id).status, "pending");
    assert.equal(reloaded.getMemory(toApprove.id).flagCount, 1);
    assert.equal(reloaded.getWatermark("chat_persist_wm")?.lastDistilledMsgId, "msg_77");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 3.5 regressions: proposal contract, temp root guard, Wave workflow protection, multi-channel dedupe, residual summary, and lossless rollback", async () => {
  const tempQaDir = fs.mkdtempSync("/tmp/wb-qa-visual.");
  try {
    const store = new MemoryStore({ rootDir: tempQaDir, storageDir: "state/memories" });

    // 1. Cross-scope long-content UI aesthetic duplicate (global pinned + repo) -> must merge via title high-overlap channel
    const { memory: uiGlobal } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "UI 视觉审美红线：严禁 AI 模板风，坚持极简克制单色桌面质感",
      summary: "严禁左侧彩色粗竖条、厚边框大卡片与花哨彩色药丸徽章，统一坚持极简单色桌面质感",
      content:
        "1. 严禁左侧彩色粗竖条和厚边框大卡片\n2. 严禁顶部堆叠彩色药丸与刺眼红球计数\n3. 优先通过表面色阶与紧凑 Flat List 建立层级，对标 Linear 与极简桌面应用风格，浅深双主题都要核对语义色可读性与对比度细节，避免任何花哨装饰或冗余边框，列表项保持轻盈紧凑。",
      tags: ["ui", "monochrome"],
      pinned: true,
      confidence: 0.94,
    });
    const { memory: uiRepo } = store.createMemory({
      kind: "preference",
      scope: "repo",
      repoKey: "example-workbench",
      title: "UI 严禁 AI 模板风，须极简克制单色桌面风",
      summary: "禁止彩色粗竖条、厚边框大卡片与花哨药丸徽章，坚持极简单色桌面风",
      content:
        "主人明确反感 AI 模板风，要求写死为长期视觉规范。禁止左侧彩色粗竖条、重边框厚卡片、花哨彩色药丸徽章和笨重纯白大按钮，改用紧凑无框列表与悬停显现次要操作，浅深双主题实屏验收。",
      tags: ["ui", "style"],
      confidence: 0.9,
    });

    // 2. Cross-scope rare strong technical slug duplicate (global + mislabeled repo) -> must merge into global & NO conflicting fix_scope
    const { memory: slugGlobal } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "CLI 模型名需用已知 slug：demo-model-v4-xhigh 而非 xxhigh",
      summary: "配置 demo-model-v4-xxhigh 会导致子进程报错退出",
      content: "症状：子进程反复以 code=1 退出，提示 model demo-model-v4-xxhigh is not recognized。根因：有效 slug 为 demo-model-v4-xhigh 而非 xxhigh，应先查可用模型列表再配置。",
      tags: ["model", "cli"],
      confidence: 0.86,
    });
    const { memory: slugWrongRepo } = store.createMemory({
      kind: "pitfall",
      scope: "repo",
      repoKey: "example-container",
      title: "review.model 必须使用有效模型名",
      summary: "配置写成无效名 demo-model-v4-xxhigh 会让评审任务反复报错退出",
      content: "症状：把 review.model 配成 demo-model-v4-xxhigh 会导致 CLI 报错 unrecognized model 退出。修复：改回有效模型 slug demo-model-v4-xhigh。",
      tags: ["model"],
      confidence: 0.78,
    });

    // 3. Same-repo cross-kind duplicate sharing rare title identifier "superseded"
    const { memory: batchDupA } = store.createMemory({
      kind: "pitfall",
      scope: "repo",
      repoKey: "example-workbench",
      title: "中途发消息会误将并行批次标记 superseded 并丢失汇总回调",
      summary: "并行批次运行中收到普通消息后被标 superseded 导致汇总回调丢失",
      content: "症状：并行研发批次运行中发普通消息，批次被错误标记 superseded，导致全员完成后不再自动汇总回调主管理。修复：仅显式重新派发才 supersede 旧批次。",
      tags: ["batch", "superseded"],
      confidence: 0.88,
    });
    const { memory: batchDupB } = store.createMemory({
      kind: "workflow",
      scope: "repo",
      repoKey: "example-workbench",
      title: "多角色并行批次勿被 superseded 打断，验收回调需主动跟进",
      summary: "避免进行中的并行批次被 superseded 打断丢失汇总回调",
      content: "踩坑：中途处理其他事务时把进行中的并行批次标记为 superseded，导致完成后不会自动汇总回调主管理。做法：保护活跃批次状态并主动跟进回调。",
      tags: ["batch", "workflow"],
      confidence: 0.82,
    });

    // 4. Core multi-step workflow mentioning Wave 1/2/3 -> MUST NOT be archived by PR_PROGRESS_NOISE_RE
    const { memory: waveWorkflow } = store.createMemory(
      {
        kind: "workflow",
        scope: "repo",
        repoKey: "example-workbench",
        title: "多研发并行大批量开发的物理互斥分工与分阶段总装",
        summary: "补充 Wave 2 细化：按物理互斥路径拆分并行开发并分阶段总装",
        trigger: "需要一次性并行改造多个模块且存在共享枢纽文件时",
        content:
          "1. Wave 1 按 ownedPaths 100% 物理互斥并行开发独立模块（如 admin-server.mjs、memory-store.mjs 外部新模块）\n2. Wave 2 统一接线枢纽文件 src/ui/app.js 与路由\n3. Wave 3 启动隔离临时目录实例做全量回归与视觉验收",
        tags: ["parallel", "workflow"],
        confidence: 0.84,
      },
      { sourceType: "auto_distill" },
    );

    // 5. Mislabeled memory referencing workbench codebase markers under another repo -> should fix_scope to example-workbench, NEVER to wb-qa-visual.*
    const { memory: mislabeledWb } = store.createMemory({
      kind: "repo_knowledge",
      scope: "repo",
      repoKey: "example-container",
      title: "静态资源版本参数与路由挂载约定",
      summary: "新增前端资源必须在 admin-server.mjs 登记 VERSIONED_UI_ASSETS",
      content: "修改 src/ui/app.js 与 collab-chat-manager.mjs 联动逻辑时，新增前端文件需同步登记到 admin-server.mjs 的 VERSIONED_UI_ASSETS 并核对 memory-store.mjs 状态。",
      tags: ["assets"],
      confidence: 0.88,
    });

    // 6. Pending ultra-high-value workflow (>= 0.90) with residual "补充：…" summary -> opt-in approve + cleanSummary suggestion
    const { memory: pendingResidual } = store.createMemory(
      {
        kind: "workflow",
        scope: "global",
        status: "pending",
        title: "多环境隔离回滚验证标准操作流程",
        summary: "补充：1) 每次发布前在独立临时目录演练备份与回滚耗时并核对字段一致性",
        trigger: "修改存储结构或发布新版本前",
        content: "1. 在隔离临时目录复制只读副本\n2. 执行备份与变更操作\n3. 触发回滚并校验字段级完全一致",
        tags: ["rollback", "sop"],
        confidence: 0.91,
      },
      { sourceType: "auto_distill" },
    );

    // 7. Seed an item with long (>200 chars) evidence.reason and multi-blank-line content for lossless rollback check
    const longEvidenceReason =
      "这是一段超过两百字符的详细历史审计证据说明，用于验证 applyMemoryHygieneProposals 备份后再调用 rollbackMemoryBackup 恢复时，replaceAllMemories 不会截断 evidence[].reason 字段，也不会破坏原始正文的空行与缩进格式——" +
      "A".repeat(180);
    const exactMultilineContent = "第一段内容\n\n\n保留三连换行与  双空格缩进\n  - 子条目";
    const { memory: losslessTarget } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "历史超长证据字段无损回滚校验条目",
      summary: "保留原始空白  不截断",
      content: "占位正文",
      confidence: 0.9,
    });
    // Write raw historical JSON directly to simulate pre-existing item with long evidence & uncollapsed whitespace
    const rawHistorical = {
      ...losslessTarget,
      content: exactMultilineContent,
      summary: "保留原始空白  不截断",
      evidence: [{ chatId: "chat_hist", chatTitle: "历史群", messageIds: ["m1"], capturedAt: 1700000000000, reason: longEvidenceReason }],
    };
    fs.writeFileSync(path.join(store.itemsDir, `${losslessTarget.id}.json`), JSON.stringify(rawHistorical, null, 2), "utf8");
    store.load();

    // Run heuristic hygiene analysis
    const report = await analyzeMemoryHygiene(store, { useLlm: false });
    assert.equal(report.ok, true);

    // Contract check: every proposal has defaultSelected (boolean), severity, targetIds, targetTitles
    for (const p of report.proposals) {
      assert.equal(typeof p.defaultSelected, "boolean", `missing defaultSelected on ${p.id}`);
      assert.ok(["high", "medium", "low"].includes(p.severity), `invalid severity on ${p.id}`);
      assert.ok(Array.isArray(p.targetIds) && p.targetIds.length > 0);
      assert.ok(Array.isArray(p.targetTitles) && p.targetTitles.length === p.targetIds.length);
      assert.ok(!String(p.suggestedRepoKey || "").includes("wb-qa-visual"), `temp root leaked into suggestedRepoKey: ${p.suggestedRepoKey}`);
    }

    // All 3 duplicate pairs merged (and slugWrongRepo merged into global without conflicting fix_scope)
    const merges = report.proposals.filter((p) => p.type === "merge");
    assert.equal(merges.length, 3, `expected 3 merges, got ${merges.length}`);
    assert.ok(merges.some((p) => p.targetIds.includes(uiGlobal.id) && p.targetIds.includes(uiRepo.id)));
    assert.ok(merges.some((p) => p.targetIds.includes(slugGlobal.id) && p.targetIds.includes(slugWrongRepo.id) && p.mergedDraft.scope === "global"));
    assert.ok(merges.some((p) => p.targetIds.includes(batchDupA.id) && p.targetIds.includes(batchDupB.id)));

    // Wave workflow MUST NOT be proposed for archive!
    assert.ok(!report.proposals.some((p) => p.type === "archive" && p.targetIds.includes(waveWorkflow.id)));

    // Mislabeled workbench item fixed to example-workbench (inferred from existing memories, NOT /tmp/wb-qa-visual.*)
    const scopeProp = report.proposals.find((p) => p.type === "fix_scope" && p.targetIds.includes(mislabeledWb.id));
    assert.ok(scopeProp, "expected fix_scope for mislabeledWb");
    assert.equal(scopeProp.suggestedRepoKey, "example-workbench");
    assert.ok(!report.proposals.some((p) => p.type === "fix_scope" && p.targetIds.includes(slugWrongRepo.id)));

    // Residual "补充：…" summary detected in approve proposal (opt-in defaultSelected: false) & residualSummaryItems
    const approveProp = report.proposals.find((p) => p.type === "approve" && p.targetIds.includes(pendingResidual.id));
    assert.ok(approveProp);
    assert.equal(approveProp.defaultSelected, false);
    assert.ok(approveProp.reason.includes("补丁前缀"));
    assert.ok(approveProp.cleanSummary && !approveProp.cleanSummary.startsWith("补充"));
    assert.ok(report.residualSummaryItems.some((r) => r.id === waveWorkflow.id));
    assert.ok(report.residualSummaryItems.some((r) => r.id === pendingResidual.id));

    // Apply all proposals (including approve with cleanSummary) -> verify cleanSummary applied
    const applyRes = applyMemoryHygieneProposals(store, report.proposals);
    assert.equal(applyRes.ok, true);
    const approvedAfter = store.getMemory(pendingResidual.id);
    assert.equal(approvedAfter.status, "active");
    assert.ok(!approvedAfter.summary.startsWith("补充"));

    // Roll back and verify 100% field-level lossless restoration (including >200-char evidence.reason and raw whitespace)
    const rbRes = rollbackMemoryBackup(store, applyRes.backupId);
    assert.equal(rbRes.ok, true);
    assert.equal(rbRes.latestBackup, null);

    const reloaded = new MemoryStore({ rootDir: tempQaDir, storageDir: "state/memories" });
    reloaded.load();
    const restoredItem = reloaded.getMemory(losslessTarget.id);
    assert.equal(restoredItem.content, exactMultilineContent);
    assert.equal(restoredItem.summary, "保留原始空白  不截断");
    assert.equal(restoredItem.evidence[0].reason, longEvidenceReason);
    assert.equal(restoredItem.evidence[0].reason.length, longEvidenceReason.length);

    // Verify low-confidence LLM gray-zone proposal receives defaultSelected: false
    const llmGray = await analyzeMemoryHygiene(reloaded, {
      useLlm: true,
      runLlm: async () => ({
        proposals: [
          {
            type: "approve",
            targetRefs: ["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#8", "#9", "#10"].filter((_, idx) => idx >= 0),
            reason: "灰区低置信候选",
            confidence: 0.72,
          },
        ],
      }),
    });
    const grayProp = llmGray.proposals.find((p) => p.source === "llm" && p.type === "approve");
    assert.ok(grayProp);
    assert.equal(grayProp.severity, "low");
    assert.equal(grayProp.defaultSelected, false);
  } finally {
    fs.rmSync(tempQaDir, { recursive: true, force: true });
  }
});

test("Tightened hygiene policy: restrained opt-in approve, speculative/low-confidence archival, single-module code noise, and strict protection guards", async () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({
      rootDir: dir,
      storageDir: "state/memories",
      repoMap: { "example-workbench": path.join(dir, "example-workbench") },
    });

    // --- A. Approve tightening: ordinary auto_distill pending items must NOT generate approve proposals ---
    const { memory: ordinaryPitfallPending } = store.createMemory(
      {
        kind: "pitfall",
        scope: "repo",
        repoKey: "example-workbench",
        status: "pending",
        title: "端口探活偶发抖动可适当增大超时窗口",
        summary: "本机端口探活偶发超时时适当放宽单次探测超时",
        content: "本地网络负载偏高时端口探活可能短暂抖动，建议将单次探活超时放宽至 3 秒以上。",
        confidence: 0.88,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: ordinaryRepoKnowledgePending } = store.createMemory(
      {
        kind: "repo_knowledge",
        scope: "repo",
        repoKey: "example-workbench",
        status: "pending",
        title: "本地启动脚本支持独立端口环境变量覆盖",
        summary: "调试服务可通过环境变量覆盖默认监听端口",
        content: "启动隔离调试服务时优先传入自定义端口环境变量，防止抢占正式版服务端口。",
        confidence: 0.91,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: subThresholdPrefPending } = store.createMemory(
      {
        kind: "preference",
        scope: "global",
        status: "pending",
        title: "技术方案汇报优先附带可复现命令",
        summary: "交付验证结果时尽量给出可直接复制执行的命令",
        content: "汇报本地构建或单测结果时，附带确切执行命令方便后续复核。",
        confidence: 0.86,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: subThresholdWorkflowPending } = store.createMemory(
      {
        kind: "workflow",
        scope: "global",
        status: "pending",
        title: "跨分支同步前先核对远端提交差异流程",
        summary: "合并前对比本地与远端提交范围避免误带无关改动",
        trigger: "准备同步上游分支前",
        content: "1. 执行 git fetch 获取远端最新提交\n2. 使用 git log 核对差异范围\n3. 确认无冲突后再执行合入",
        confidence: 0.88,
      },
      { sourceType: "auto_distill" },
    );

    // --- B. Ultra-high-value approve candidates: allowed, ALWAYS defaultSelected: false ---
    const { memory: explicitPending } = store.createMemory(
      {
        kind: "pitfall",
        scope: "global",
        status: "pending",
        title: "显式保存的跨环境代理证书校验避坑",
        summary: "内网代理自签证书场景需显式配置受信任 CA 证书路径",
        content: "在企业代理网络下运行 Node 抓取脚本时，必须指定 NODE_EXTRA_CA_CERTS 指向企业根证书，切勿关闭全局 TLS 校验。",
        confidence: 0.85,
      },
      { sourceType: "agent_explicit" },
    );
    const { memory: highConfPrefPending } = store.createMemory(
      {
        kind: "preference",
        scope: "global",
        status: "pending",
        title: "所有代码评审回复必须结论先行并附根因",
        summary: "技术答复先给结论再列验证证据，拒绝冗余客套",
        content: "输出评审复核或缺陷定位结论时，首段直接陈述判断与修法，再补充影响范围与回归验证记录。",
        confidence: 0.89,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: highConfWorkflowPending } = store.createMemory(
      {
        kind: "workflow",
        scope: "global",
        status: "pending",
        title: "生产变更灰度放量与指标回滚标准操作流",
        summary: "按 10%-50%-100% 灰度放量并在错误率上升时一键回滚",
        trigger: "执行线上核心服务发布变更时",
        content: "1. 先发布 10% 灰度观察核心错误率与延迟 15 分钟\n2. 指标稳定后逐步扩量至 50% 与全量\n3. 任一指标越线立即回滚至上一稳定版本",
        confidence: 0.92,
      },
      { sourceType: "auto_distill" },
    );

    // --- C. Low-confidence & speculative items -> archive ---
    const { memory: lowConfPending } = store.createMemory(
      {
        kind: "pitfall",
        scope: "repo",
        repoKey: "example-workbench",
        status: "pending",
        title: "长轮询连接断开重连延迟现象",
        summary: "弱网切回后重连耗时可能偏长",
        content: "系统休眠唤醒后长轮询通道恢复较慢，可能需要等待下一轮心跳超时后重新建连。",
        confidence: 0.68,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: veryLowConfPending } = store.createMemory(
      {
        kind: "repo_knowledge",
        scope: "repo",
        repoKey: "example-workbench",
        status: "pending",
        title: "临时缓存目录刷新周期备忘",
        summary: "本地临时文件大约十分钟自动清理一次",
        content: "观察到临时目录里的缓存文件隔一段时间会被清理，但未确认具体触发条件。",
        confidence: 0.59,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: speculativePending } = store.createMemory(
      {
        kind: "pitfall",
        scope: "repo",
        repoKey: "example-workbench",
        status: "pending",
        title: "队列重试退避上限（推测，待验证）",
        summary: "推测任务队列最大退避时间为 60 秒，具体实现待验证",
        content: "根据日志时间戳间隔推测默认退避上限为 60 秒，尚未核对服务端源码确认，待验证。",
        confidence: 0.78,
      },
      { sourceType: "auto_distill" },
    );

    // --- D. Single-module code implementation / bugfix / low-reuse title noise -> archive ---
    const { memory: denseImplNoise } = store.createMemory(
      {
        kind: "repo_knowledge",
        scope: "repo",
        repoKey: "example-workbench",
        title: "收件箱聚合接口参数与列表行渲染映射",
        summary: "GET /api/inbox 支持 includeDismissed、pageSize 参数，renderInboxRow 读取多字段",
        content:
          "在 src/ui/inbox-panel.js 中由 buildInboxQuery() 拼接 GET /api/inbox?includeDismissed=1&pageSize=20，renderInboxRow() 读取 unreadCount、badgeTone、lastReplyAt、ownerId 并调用 handleDismissItem() 更新 dismissedIds。",
        confidence: 0.81,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: titleLowReuseActive } = store.createMemory(
      {
        kind: "repo_knowledge",
        scope: "repo",
        repoKey: "example-workbench",
        title: "记忆面板筛选栏前端接入边界与设计约定",
        summary: "筛选栏折叠态与次要按钮显示规则",
        content: "筛选栏默认仅显示一级状态切换项，高级搜索与归档开关收进折叠区避免首屏拥挤。",
        confidence: 0.82,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: reviewBlockerPending } = store.createMemory(
      {
        kind: "pitfall",
        scope: "repo",
        repoKey: "example-workbench",
        status: "pending",
        title: "批量工具栏评审高频阻塞点",
        summary: "修复了 statusFilter 切换未清空 selectedIds 导致批量按钮误亮，新增入参 includeArchived",
        content:
          "本次修复评审阻塞点：filterByStatus() 切换后清空 selectedIds；GET /api/memories 新增入参 includeArchived 与 showSuperseded；空列表时隐藏 batchToolbar。",
        confidence: 0.77,
      },
      { sourceType: "auto_distill" },
    );

    // --- E. Strict protection guards (MUST NEVER be proposed for archive) ---
    const { memory: pinnedPrefProtected } = store.createMemory(
      {
        kind: "preference",
        scope: "global",
        title: "置顶视觉红线：坚持单色桌面质感",
        summary: "禁止花哨彩色标签与厚边框卡片，保持极简单色桌面风",
        content: "任何界面改造都必须遵守单色克制原则，禁止左侧彩色粗竖条、厚边框大卡片与刺眼红球计数。",
        pinned: true,
        confidence: 0.96,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: coreWorkflowProtected } = store.createMemory(
      {
        kind: "workflow",
        scope: "repo",
        repoKey: "example-workbench",
        title: "隔离目录记忆体检验证工作流",
        summary: "通过隔离临时目录副本演练体检分析、应用与回滚",
        trigger: "修改记忆体检规则并需要本地验证时",
        content:
          "1. 复制记忆索引与条目到独立临时目录\n2. 在隔离目录执行 analyzeMemoryHygiene 检查提案构成\n3. 验证应用与回滚后字段一致且不触碰正式目录",
        confidence: 0.84,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: activeExplicitProtected } = store.createMemory(
      {
        kind: "repo_knowledge",
        scope: "repo",
        repoKey: "example-workbench",
        title: "显式保存的工作区同步核心契约设计约定",
        summary: "包含 reconcileWorkspaceLock、syncWorkspaceState、POST /api/workspaces/sync 等契约要点",
        content:
          "显式沉淀：在 src/workspace-sync.mjs 中 reconcileWorkspaceLock()、syncWorkspaceState()、releaseLeaseToken() 对接 POST /api/workspaces/sync 的 workspaceRevision 与 lockOwnerId 字段契约，不得破坏向后兼容。",
        confidence: 0.92,
      },
      { sourceType: "agent_explicit" },
    );
    const { memory: activePrefProtected } = store.createMemory(
      {
        kind: "preference",
        scope: "global",
        title: "界面交互保持单色克制且拒绝弹窗打扰",
        summary: "常规细节自行收敛，减少高频阻塞点与冗余弹窗",
        content: "保持界面克制整洁，不堆砌花哨标签或冗余提示框，高频交互直接就地反馈。",
        confidence: 0.86,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: negatedSpeculationProtected } = store.createMemory(
      {
        kind: "pitfall",
        scope: "global",
        title: "排查线上故障须先抓证据再定根因",
        summary: "定位故障时不要凭推测修改生产配置",
        content: "遇到偶发超时故障时，不要主观推测根因，也严禁凭猜测调整连接池参数，必须先保留完整错误栈与耗时指标再修复。",
        confidence: 0.9,
      },
      { sourceType: "auto_distill" },
    );
    const { memory: diagnosticPitfallProtected } = store.createMemory(
      {
        kind: "pitfall",
        scope: "repo",
        repoKey: "example-workbench",
        title: "静态资源版本参数与视图缓存失效排查要点",
        summary: "新增脚本需登记静态资产清单且置顶字段需纳入渲染缓存键",
        content:
          "症状：新增静态文件后浏览器命中旧缓存或置顶按钮文案不刷新。根因：1) src/admin-server.mjs 未登记资产版本；2) src/ui/app.js 的 computeViewRenderKey 未纳入 pinnedAt 导致 slotKeys 不失效。修复：同步登记并补充回归测试。",
        confidence: 0.93,
      },
      { sourceType: "auto_distill" },
    );

    const report = await analyzeMemoryHygiene(store, { useLlm: false });
    assert.equal(report.ok, true);

    // 0. Ensure none of the distinct fixtures collided into accidental merges
    assert.equal(report.proposals.filter((p) => p.type === "merge").length, 0);

    // 1. Approve proposals: ONLY explicitPending, highConfPrefPending, highConfWorkflowPending — ALL defaultSelected: false
    const approveProps = report.proposals.filter((p) => p.type === "approve");
    const approvedIds = approveProps.flatMap((p) => p.targetIds).sort();
    assert.deepEqual(
      approvedIds,
      [explicitPending.id, highConfPrefPending.id, highConfWorkflowPending.id].sort(),
    );
    for (const p of approveProps) {
      assert.equal(p.defaultSelected, false, `approve proposal ${p.id} must NEVER defaultSelected=true`);
    }
    for (const excluded of [
      ordinaryPitfallPending.id,
      ordinaryRepoKnowledgePending.id,
      subThresholdPrefPending.id,
      subThresholdWorkflowPending.id,
    ]) {
      assert.ok(!approvedIds.includes(excluded), `ordinary pending ${excluded} must not get approve proposal`);
    }

    // 2. Archive proposals: low-conf, speculative, single-module code details, low-reuse title, review blocker log
    const archiveByTarget = new Map();
    for (const p of report.proposals.filter((x) => x.type === "archive")) {
      for (const id of p.targetIds) archiveByTarget.set(id, p);
    }

    // Low-confidence pending (0.68 gray-zone) -> gentle opt-in archive
    assert.ok(archiveByTarget.has(lowConfPending.id), "expected archive proposal for lowConfPending");
    assert.equal(archiveByTarget.get(lowConfPending.id).defaultSelected, false);
    assert.ok(archiveByTarget.get(lowConfPending.id).reason.includes("0.72"));

    // Very low-confidence pending (0.59) -> defaultSelected: true
    assert.ok(archiveByTarget.has(veryLowConfPending.id), "expected archive proposal for veryLowConfPending");
    assert.equal(archiveByTarget.get(veryLowConfPending.id).defaultSelected, true);

    // Speculative pending ("推测，待验证") -> defaultSelected: true
    assert.ok(archiveByTarget.has(speculativePending.id), "expected archive proposal for speculativePending");
    assert.equal(archiveByTarget.get(speculativePending.id).defaultSelected, true);
    assert.ok(archiveByTarget.get(speculativePending.id).reason.includes("推测"));

    // Single-module dense implementation details (active, 0.81) -> gentle opt-in archive (defaultSelected: false)
    assert.ok(archiveByTarget.has(denseImplNoise.id), "expected archive proposal for denseImplNoise");
    assert.equal(archiveByTarget.get(denseImplNoise.id).defaultSelected, false);
    assert.equal(archiveByTarget.get(denseImplNoise.id).severity, "medium");

    // Low-reuse title ("前端接入边界与设计约定", active) -> gentle opt-in archive (defaultSelected: false)
    assert.ok(archiveByTarget.has(titleLowReuseActive.id), "expected archive proposal for titleLowReuseActive");
    assert.equal(archiveByTarget.get(titleLowReuseActive.id).defaultSelected, false);

    // Multi-signal pending review blocker + bugfix log + dense code details -> defaultSelected: true
    assert.ok(archiveByTarget.has(reviewBlockerPending.id), "expected archive proposal for reviewBlockerPending");
    assert.equal(archiveByTarget.get(reviewBlockerPending.id).defaultSelected, true);

    // 3. Protected memories must NEVER be proposed for archive
    for (const protectedId of [
      pinnedPrefProtected.id,
      coreWorkflowProtected.id,
      activeExplicitProtected.id,
      activePrefProtected.id,
      negatedSpeculationProtected.id,
      diagnosticPitfallProtected.id,
    ]) {
      assert.ok(!archiveByTarget.has(protectedId), `protected item ${protectedId} must NOT be proposed for archive`);
    }

    // 4. Hybrid LLM mode must ALSO enforce strict approve eligibility AND defaultSelected: false even if LLM sets defaultSelected: true
    const hybrid = await analyzeMemoryHygiene(store, {
      useLlm: true,
      runLlm: async () => ({
        proposals: [
          {
            type: "approve",
            targetRefs: [ordinaryPitfallPending.id],
            reason: "LLM 误建议批量采纳普通自动提炼待审",
            confidence: 0.92,
            defaultSelected: true,
          },
          {
            type: "approve",
            targetRefs: [explicitPending.id],
            reason: "显式保存的高价值避坑记忆",
            confidence: 0.95,
            defaultSelected: true,
          },
        ],
      }),
    });
    const hybridApproves = hybrid.proposals.filter((p) => p.type === "approve");
    assert.ok(!hybridApproves.some((p) => p.targetIds.includes(ordinaryPitfallPending.id)));
    const llmExplicitApprove = hybridApproves.find((p) => p.source === "llm" && p.targetIds.includes(explicitPending.id));
    assert.ok(llmExplicitApprove);
    assert.equal(llmExplicitApprove.defaultSelected, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
