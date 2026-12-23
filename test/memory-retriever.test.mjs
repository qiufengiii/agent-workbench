import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryStore } from "../src/memory-store.mjs";
import {
  computeLexicalRelevance,
  computeRecencyMultiplier,
  extractHybridTokens,
  isLowInfoIncrementalQuery,
  resolveChatRepoKey,
  retrieveMemories,
  scoreMemoryEntry,
} from "../src/memory-retriever.mjs";
import {
  areMemoriesNearDuplicate,
  dedupeScoredMemories,
  findDuplicateMemoryEntry,
  mergeMemoryDraftIntoExisting,
} from "../src/memory/memory-dedupe.mjs";

function makeTempDir(prefix = "workbench-memory-retriever-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("retrieveMemories isolates repo scopes, filters by role, respects pinned guarantee, and packs workflow index", () => {
  const dir = makeTempDir();
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

  // Repo A memory (should match example-server)
  const { memory: repoA } = store.createMemory({
    kind: "pitfall",
    scope: "repo",
    repoKey: "example-server",
    roles: ["dev"],
    title: "example-server 鉴权锁并发死锁避坑",
    trigger: "修改鉴权中间件与 token 刷新锁逻辑时",
    content: "刷新 token 必须使用单飞锁避免并发失效",
    tags: ["鉴权", "并发", "token"],
    confidence: 0.94,
  });

  // Repo B memory (MUST NOT leak into example-server!)
  store.createMemory({
    kind: "pitfall",
    scope: "repo",
    repoKey: "example-hub",
    roles: ["dev"],
    title: "example-hub 鉴权页面样式问题",
    trigger: "修改前端鉴权页面时",
    content: "检查 CSS 变量",
    tags: ["鉴权", "css"],
    confidence: 0.95,
  });

  // QA-only memory (MUST NOT leak to dev role)
  store.createMemory({
    kind: "workflow",
    scope: "repo",
    repoKey: "example-server",
    roles: ["qa"],
    title: "QA 专属冒烟回归清单",
    trigger: "执行鉴权回归测试时",
    content: "检查所有边界用例",
    confidence: 0.9,
  });

  // Global pinned preference (should always be guaranteed)
  const { memory: pinnedPref } = store.createMemory({
    kind: "preference",
    scope: "global",
    roles: ["all"],
    title: "评审修复遵循推前质量门禁",
    trigger: "处理 MR 评审意见并推送前",
    content: "必须补齐反例回归单测并做 diff 对抗自审",
    pinned: true,
    confidence: 0.95,
  });

  // Extra relevant workflow (should appear in progressive disclosure workflowIndex when maxItems=2)
  const { memory: relevantWf } = store.createMemory({
    kind: "workflow",
    scope: "global",
    roles: ["all"],
    title: "鉴权 token 并发刷新故障演练流程",
    trigger: "排查鉴权 token 死锁与刷新超时时",
    content: "1. 抓取鉴权锁耗时\n2. 回放并发刷新请求",
    confidence: 0.85,
  });

  // Unrelated global workflow (MUST be filtered out of workflowIndex by relevance gate!)
  const { memory: unrelatedWf } = store.createMemory({
    kind: "workflow",
    scope: "global",
    roles: ["all"],
    title: "灰度发布前依赖审计流程",
    trigger: "发版前检查依赖锁文件时",
    content: "1. 校验 pnpm-lock.yaml\n2. 核对 changelog",
    confidence: 0.85,
  });

  // Pending memory (should be excluded by default)
  store.createMemory({
    kind: "pitfall",
    scope: "repo",
    repoKey: "example-server",
    title: "待审核的候选记忆",
    content: "尚未审核",
    status: "pending",
    confidence: 0.72,
  });

  const res = retrieveMemories(store, {
    query: "排查 example-server 鉴权 token 并发刷新死锁",
    repoKey: "example-server",
    role: "dev",
    maxItems: 2,
    maxWorkflowIndex: 4,
    maxChars: 2400,
    includeGlobalCatalog: false,
  });

  assert.deepEqual(
    res.injectedIds.sort(),
    [repoA.id, pinnedPref.id].sort(),
  );
  assert.ok(!res.promptText.includes("example-hub"));
  assert.ok(!res.promptText.includes("QA 专属冒烟回归清单"));
  assert.ok(!res.promptText.includes("待审核的候选记忆"));

  // Progressive disclosure includes relevant workflow and excludes unrelated global workflow
  assert.equal(res.workflowIndex.length, 1);
  assert.equal(res.workflowIndex[0].id, relevantWf.id);
  assert.ok(res.promptText.includes("更多可用工作流目录"));
  assert.ok(res.promptText.includes(relevantWf.id));
  assert.ok(!res.promptText.includes(unrelatedWf.id));

  fs.rmSync(dir, { recursive: true, force: true });
});

test("resolveChatRepoKey extracts canonical repoKey from MR metadata and worktree path", () => {
  const chat = {
    id: "chat_1",
    defaultCwd: "/tmp/state/worktrees/example-server-mr888-beef01",
    members: [{ id: "m1", role: "mr_review", mr: { repoName: "example-server" } }],
  };
  assert.equal(resolveChatRepoKey(chat, { repoMap: { "example-server": "/Users/test/example-server" } }), "example-server");
});

test("scoreMemoryEntry avoids cross-store same-length token cache collisions and invalidates on in-place tag edits", () => {
  const entryA = {
    id: "m_collide",
    kind: "workflow",
    scope: "global",
    roles: ["all"],
    title: "deploy nginx",
    trigger: "",
    summary: "",
    tags: [],
    confidence: 0.9,
  };
  const entryB = {
    id: "m_collide",
    kind: "workflow",
    scope: "global",
    roles: ["all"],
    title: "debug docker",
    trigger: "",
    summary: "",
    tags: [],
    confidence: 0.9,
  };

  const qNginx = extractHybridTokens("deploy nginx");
  const qDocker = extractHybridTokens("debug docker");

  const scoreANginx = scoreMemoryEntry(entryA, { queryTokens: qNginx, role: "dev" });
  const scoreBNginx = scoreMemoryEntry(entryB, { queryTokens: qNginx, role: "dev" });
  const scoreBDocker = scoreMemoryEntry(entryB, { queryTokens: qDocker, role: "dev" });

  assert.ok(scoreANginx > scoreBNginx + 1.0, `entryB must not inherit entryA's cached nginx tokens (${scoreANginx} vs ${scoreBNginx})`);
  assert.ok(scoreBDocker > scoreBNginx + 1.0, `entryB must match docker tokens cleanly (${scoreBDocker} vs ${scoreBNginx})`);

  // In-place mutation of entry.tags (same array ref, same length, same updatedAt)
  const entryC = {
    id: "m_inplace_tags",
    kind: "pitfall",
    scope: "global",
    roles: ["all"],
    title: "general note",
    trigger: "",
    summary: "",
    tags: ["alpha"],
    updatedAt: 1000,
    confidence: 0.9,
  };
  const qAlpha = extractHybridTokens("alpha");
  const qOmega = extractHybridTokens("omega");

  const beforeAlpha = scoreMemoryEntry(entryC, { queryTokens: qAlpha, role: "dev" });
  const beforeOmega = scoreMemoryEntry(entryC, { queryTokens: qOmega, role: "dev" });
  assert.ok(beforeAlpha > beforeOmega + 1.0);

  entryC.tags[0] = "omega";
  const afterAlpha = scoreMemoryEntry(entryC, { queryTokens: qAlpha, role: "dev" });
  const afterOmega = scoreMemoryEntry(entryC, { queryTokens: qOmega, role: "dev" });
  assert.ok(afterOmega > afterAlpha + 1.0, `in-place tags[0] edit must invalidate cached tag tokens (${afterOmega} vs ${afterAlpha})`);
});

test("retrieveMemories enforces hard minRelevanceScore gate, stopword filtering, and pinned/high-conf preference guarantees", () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

    // Unrelated repo pitfalls that share only generic Chinese stopwords ("如何/优化/修改/代码/文件/测试")
    const { memory: unrelated1 } = store.createMemory({
      kind: "pitfall",
      scope: "repo",
      repoKey: "example-server",
      title: "Kafka 消费者组重平衡超时排查",
      summary: "如何优化和修改消费者心跳代码与配置文件测试",
      trigger: "处理 Kafka 分区消费延迟问题时",
      content: "调大 max.poll.interval.ms",
      confidence: 0.95,
    });
    const { memory: unrelated2 } = store.createMemory({
      kind: "repo_knowledge",
      scope: "repo",
      repoKey: "example-server",
      title: "GraphQL Schema 自动生成命令",
      summary: "修改当前代码文件后进行功能测试查看",
      content: "执行 yarn codegen",
      confidence: 0.92,
    });

    // Global high-confidence preference (>= 0.9) -> allowed to pass even with low lexical overlap
    const { memory: globalPrefHigh } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "汇报结论先行不写冗余废话",
      summary: "保持回复简洁直接",
      content: "所有交付报告先给结论和改动清单",
      confidence: 0.92,
    });

    // Global low-confidence preference (< 0.9) -> subject to lexical gate
    const { memory: globalPrefLow } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "草稿阶段的图标风格设想",
      summary: "待验证的图标方案",
      content: "使用线性图标",
      confidence: 0.82,
    });

    // 3 pinned items -> only top 2 guaranteed when unrelated
    const { memory: pin1 } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "置顶底线规则一：严禁硬编码密钥",
      summary: "所有凭证通过环境变量读取",
      content: "禁止明文写入仓库",
      pinned: true,
      confidence: 0.98,
    });
    const { memory: pin2 } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "置顶底线规则二：开发调试隔离端口",
      summary: "开发期禁止抢占正式服务端口",
      content: "使用独立端口和临时数据目录",
      pinned: true,
      confidence: 0.97,
    });
    const { memory: pin3 } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "置顶规则三：冷门低优先级打印格式",
      summary: "低优先级置顶项",
      content: "打印时间戳使用 ISO8601",
      pinned: true,
      confidence: 0.65,
    });

    // Query about a completely different topic + heavy Chinese stopwords
    const query = "如何优化和修改当前代码文件进行测试查看 WebSocket 心跳断连重连问题";
    const toks = extractHybridTokens(query);
    assert.ok(!toks.words.has("如何") && !toks.bigrams.has("如何"));
    assert.ok(!toks.words.has("优化") && !toks.bigrams.has("优化"));
    assert.ok(!toks.words.has("代码") && !toks.bigrams.has("代码"));
    assert.ok(!toks.words.has("测试") && !toks.bigrams.has("测试"));
    assert.ok(toks.words.has("websocket"));

    // unrelated1 shares only a weak summary coincidence ("心跳") -> lexicalScore < 0.55;
    // unrelated2 shares only stopwords ("修改/当前/代码/文件/进行/测试/查看") -> lexicalScore === 0.
    const lex1 = computeLexicalRelevance(unrelated1, query);
    assert.ok(lex1 < 0.55, `weak single-term summary coincidence must stay below 0.55 (got ${lex1})`);
    assert.equal(computeLexicalRelevance(unrelated2, query), 0);

    const res = retrieveMemories(store, {
      query,
      repoKey: "example-server",
      role: "dev",
      maxItems: 4,
      minRelevanceScore: 0.55,
    });

    // Only pin1, pin2, and globalPrefHigh enter; unrelated1, unrelated2, globalPrefLow, pin3 are eliminated
    // Notice we do NOT pad to maxItems=4!
    assert.equal(res.selected.length, 3);
    assert.deepEqual(res.injectedIds.sort(), [pin1.id, pin2.id, globalPrefHigh.id].sort());
    assert.ok(!res.injectedIds.includes(unrelated1.id));
    assert.ok(!res.injectedIds.includes(unrelated2.id));
    assert.ok(!res.injectedIds.includes(globalPrefLow.id));
    assert.ok(!res.injectedIds.includes(pin3.id));

    // Empty query bypasses lexical gate and returns top-K up to maxItems
    const browseRes = retrieveMemories(store, {
      query: "",
      repoKey: "example-server",
      role: "dev",
      maxItems: 4,
    });
    assert.equal(browseRes.selected.length, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scoreMemoryEntry eliminates hitCount Matthew-effect boost and penalizes flagCount > 0 by 0.4x", () => {
  const nowMs = Date.now();
  const base = {
    id: "m_score_base",
    kind: "pitfall",
    scope: "repo",
    repoKey: "example-server",
    roles: ["dev"],
    title: "Redis 单飞锁防止缓存雪崩",
    trigger: "处理高并发热点缓存击穿时",
    summary: "使用 singleflight 合并并发回源",
    tags: ["redis", "singleflight"],
    confidence: 0.9,
    updatedAt: nowMs,
    hitCount: 0,
    flagCount: 0,
  };
  const highHits = { ...base, id: "m_score_hits", hitCount: 999 };
  const flagged = { ...base, id: "m_score_flagged", flagCount: 1 };

  const q = extractHybridTokens("redis singleflight 缓存击穿");
  const baseScore = scoreMemoryEntry(base, { queryTokens: q, repoKey: "example-server", role: "dev", nowMs });
  const highHitsScore = scoreMemoryEntry(highHits, { queryTokens: q, repoKey: "example-server", role: "dev", nowMs });
  const flaggedScore = scoreMemoryEntry(flagged, { queryTokens: q, repoKey: "example-server", role: "dev", nowMs });

  assert.equal(highHitsScore, baseScore, "hitCount must not inflate retrieval score");
  assert.ok(
    Math.abs(flaggedScore - baseScore * 0.4) < 0.001,
    `flagged entry must be penalized by 0.4x (got ${flaggedScore} vs expected ${baseScore * 0.4})`,
  );
});

test("computeRecencyMultiplier applies kind-differentiated decay so old workflows beat zero-lexical new prefs", () => {
  const dir = makeTempDir();
  try {
    const nowMs = Date.now();
    const DAY = 24 * 60 * 60 * 1000;

    const wf240High = { kind: "workflow", confidence: 0.92, flagCount: 0, updatedAt: nowMs - 240 * DAY };
    const wf400Mid = { kind: "workflow", confidence: 0.85, flagCount: 0, updatedAt: nowMs - 400 * DAY };
    const pref400Flagged = { kind: "preference", confidence: 0.95, flagCount: 1, updatedAt: nowMs - 400 * DAY };
    const pitfall240 = { kind: "pitfall", confidence: 0.95, flagCount: 0, updatedAt: nowMs - 240 * DAY };
    const pinnedOld = { kind: "pitfall", pinned: true, confidence: 0.9, updatedAt: nowMs - 800 * DAY };

    assert.equal(computeRecencyMultiplier(wf240High, nowMs), 0.94);
    assert.equal(computeRecencyMultiplier(wf400Mid, nowMs), 0.90);
    assert.equal(computeRecencyMultiplier(pref400Flagged, nowMs), 0.90);
    assert.equal(computeRecencyMultiplier(pitfall240, nowMs), 0.72);
    assert.equal(computeRecencyMultiplier(pinnedOld, nowMs), 1.0);

    // Real retrieval: 400-day-old matching workflow beats zero-lexical brand-new high-conf preferences
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    const { memory: oldWf } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "通过 POST /api/chats 新建独立协作对话",
      trigger: "用户要求新建对话或另开对话时",
      summary: "调用工作台 Bridge API 创建独立协作对话",
      content: "POST $WORKBENCH_BRIDGE_URL/api/chats",
      confidence: 0.91,
    });
    const idx = store._indexMap.get(oldWf.id);
    idx.createdAt = nowMs - 400 * DAY;
    idx.updatedAt = nowMs - 400 * DAY;
    idx.lastHitAt = 0;

    for (let i = 0; i < 3; i++) {
      store.createMemory({
        kind: "preference",
        scope: "global",
        title: `全新全局偏好规则 ${i + 1}`,
        trigger: `通用输出场景 ${i + 1}`,
        summary: `保持清晰简洁格式 ${i + 1}`,
        content: `偏好说明 ${i + 1}`,
        confidence: 0.96,
      });
    }

    const res = retrieveMemories(store, {
      query: "帮我新建对话拆一个新主题",
      repoKey: "demo-repo",
      role: "moderator",
      maxItems: 2,
      minRelevanceScore: 0.55,
      nowMs,
    });
    assert.ok(res.injectedIds.includes(oldWf.id), "400-day-old matching workflow must beat zero-lexical new preferences");
    assert.equal(res.diagnostics.selectedCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("areMemoriesNearDuplicate clusters new-chat workflow variants without false-positiving distinct workflows", () => {
  const wf1 = {
    id: "m_chat_1",
    kind: "workflow",
    scope: "global",
    title: "通过 POST /api/chats 新建独立协作对话",
    summary: "在群里拆分新主题时调用 Bridge API POST /api/chats 创建独立协作对话",
    trigger: "需要新建对话或另开对话拆分新主题时",
    content: "执行 curl -X POST $WORKBENCH_BRIDGE_URL/api/chats 创建新协作对话并启动",
    tags: ["协作对话", "api", "新建"],
  };
  const wf2 = {
    id: "m_chat_2",
    kind: "workflow",
    scope: "global",
    title: "通过 Bridge API 自动新建独立协作对话",
    summary: "通过 POST /api/chats 接口自动新建独立协作对话",
    trigger: "用户要求另开新对话拆分任务时",
    content: "调用 $WORKBENCH_BRIDGE_URL/api/chats 传入 title 与 initialMessage",
    tags: ["协作对话", "api"],
  };
  const wf3 = {
    id: "m_chat_3",
    kind: "workflow",
    scope: "global",
    title: "新建并启动协作对话",
    summary: "通过 POST /api/chats 新建独立协作对话并立即启动",
    trigger: "拆分新主题需要另开独立对话时",
    content: "调用 POST $WORKBENCH_BRIDGE_URL/api/chats 创建并启动协作对话",
    tags: ["协作对话", "api"],
  };

  const distinctBug = {
    id: "m_bug",
    kind: "workflow",
    scope: "global",
    title: "遇到本地 Agent Workbench App 软件 Bug 时在 example-app 新建协作对话排查",
    summary: "发现客户端软件崩溃、调度卡死或 UI 缺陷时拉起专项排查对话",
    trigger: "任意对话中发现本地 App 自身代码 Bug 时",
    content: "切换到 example-app 工作区定位根因并修复回归",
    tags: ["bug", "排查"],
  };
  const distinctMrReport = {
    id: "m_mr_report",
    kind: "workflow",
    scope: "global",
    title: "MR 合并前必报",
    summary: "核准全绿后先向用户汇报评审改动清单与上线前操作再合并",
    trigger: "准备合入 PR/MR 前",
    content: "禁止跳过汇报直接执行 merge",
    tags: ["mr", "合并"],
  };
  const distinctMrBranch = {
    id: "m_mr_branch",
    kind: "workflow",
    scope: "global",
    title: "MR 默认目标分支 release_MMDD",
    summary: "创建 MR 时默认指向当周 release_MMDD 分支而非主干",
    trigger: "发起 MR 或配置目标分支时",
    content: "先确认当期发布分支命名规则",
    tags: ["mr", "分支"],
  };

  assert.equal(areMemoriesNearDuplicate(wf1, wf2).duplicate, true);
  assert.equal(areMemoriesNearDuplicate(wf1, wf3).duplicate, true);
  assert.equal(areMemoriesNearDuplicate(wf2, wf3).duplicate, true);
  assert.equal(areMemoriesNearDuplicate(wf1, distinctBug).duplicate, false);
  assert.equal(areMemoriesNearDuplicate(wf3, distinctBug).duplicate, false);
  assert.equal(areMemoriesNearDuplicate(distinctMrReport, distinctMrBranch).duplicate, false);
  assert.equal(areMemoriesNearDuplicate(wf1, distinctMrReport).duplicate, false);

  const dedupedRes = dedupeScoredMemories([
    { entry: wf1, score: 5 },
    { entry: wf2, score: 4.8 },
    { entry: wf3, score: 4.5 },
    { entry: distinctBug, score: 4.2 },
    { entry: distinctMrReport, score: 3.9 },
    { entry: distinctMrBranch, score: 3.7 },
  ]);
  assert.deepEqual(
    dedupedRes.kept.map((x) => x.entry.id),
    ["m_chat_1", "m_bug", "m_mr_report", "m_mr_branch"],
  );
  assert.equal(dedupedRes.deduped.length, 2);

  // findDuplicateMemoryEntry + mergeMemoryDraftIntoExisting
  const hit = findDuplicateMemoryEntry(wf3, [
    { ...distinctMrReport, status: "active" },
    { ...wf1, status: "active" },
  ]);
  assert.equal(hit.duplicate, true);
  assert.equal(hit.matchedId, "m_chat_1");
  // Archived / superseded entries are ignored unless includeInactive: true
  const archivedMiss = findDuplicateMemoryEntry(wf3, [{ ...wf1, status: "archived" }]);
  assert.equal(archivedMiss.duplicate, false);
  const merged = mergeMemoryDraftIntoExisting(wf1, {
    ...wf3,
    content: "额外补充：创建后返回 chatId 供引用",
    tags: ["新建", "chat"],
    antiPatterns: ["禁止重复建群"],
  });
  assert.equal(merged.title, wf1.title);
  assert.ok(merged.content.includes("额外补充：创建后返回 chatId 供引用"));
  assert.ok(merged.tags.includes("chat"));
  assert.ok(merged.antiPatterns.includes("禁止重复建群"));
});

test("first-turn unrelated query still emits deduped high-priority global catalog within 2400 chars", () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    const topics = [
      ["通过 POST /api/chats 新建独立协作对话", "拆分新主题另开对话时"],
      ["MR 合并前必报清单", "准备合入 MR 前"],
      ["发布流水线标准核对流程", "执行发版部署时"],
      ["数据库迁移回滚应急流程", "执行 DDL 变更前"],
      ["线上告警根因复盘模板", "定位生产异常后"],
      ["前端双主题视觉验收清单", "修改 UI 样式后"],
      ["跨仓库契约变更同步流程", "修改共享接口协议时"],
      ["性能剖析与火焰图采样流程", "排查延迟毛刺时"],
    ];
    for (const [title, trigger] of topics) {
      store.createMemory({
        kind: "workflow",
        scope: "global",
        title,
        trigger,
        content: `${title} 详细步骤`,
        confidence: 0.9,
      });
    }
    // Near-duplicate sibling must be deduped out of catalog
    store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "通过 Bridge API 自动新建独立协作对话",
      trigger: "另开独立对话拆分主题时",
      content: "POST /api/chats",
      confidence: 0.88,
    });
    // Low-confidence / flagged / other-repo MUST be excluded from global catalog
    const { memory: lowConf } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "低置信草稿工作流",
      trigger: "草稿",
      content: "草稿",
      confidence: 0.65,
    });
    const { memory: flaggedWf } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "已标记待复审工作流",
      trigger: "旧规则",
      content: "旧",
      confidence: 0.92,
    });
    store._indexMap.get(flaggedWf.id).flagCount = 1;
    const { memory: otherRepoWf } = store.createMemory({
      kind: "workflow",
      scope: "repo",
      repoKey: "unrelated-other-repo",
      title: "其他仓库专属工作流",
      trigger: "他仓操作",
      content: "他仓",
      confidence: 0.95,
    });

    const res = retrieveMemories(store, {
      query: "帮我设计一个 3D 游戏角色模型材质和着色器",
      repoKey: "demo-repo",
      role: "moderator",
      maxItems: 4,
      maxWorkflowIndex: 8,
      maxChars: 2400,
    });

    assert.equal(res.workflowIndex.length, 8);
    assert.ok(res.promptText.includes("更多可用工作流目录"));
    assert.ok(res.promptText.length <= 2400);
    const catalogIds = res.workflowIndex.map((w) => w.id);
    assert.ok(!catalogIds.includes(lowConf.id));
    assert.ok(!catalogIds.includes(flaggedWf.id));
    assert.ok(!catalogIds.includes(otherRepoWf.id));
    for (const wf of res.workflowIndex) {
      assert.ok(res.promptText.includes(wf.id), `catalog entry ${wf.id} must fit inside 2400-char prompt`);
    }
    assert.equal(res.diagnostics.workflowIndexCount, 8);
    assert.ok(res.diagnostics.deduped >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("incremental mode filters low-info acks, hits short commands, excludes injected & duplicate siblings, and reports diagnostics", () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    for (const ack of ["", "收到", "好的", "好", "ok", "yes", "谢谢", "确认", "明白", "了解", "继续", "嗯", "+1", "lgtm", "好的，收到！"]) {
      assert.equal(isLowInfoIncrementalQuery(ack), true, `should suppress low-info ack: ${JSON.stringify(ack)}`);
    }
    for (const cmd of ["发布", "上线", "合入", "新建对话", "回滚"]) {
      assert.equal(isLowInfoIncrementalQuery(cmd), false, `must keep real short command: ${JSON.stringify(cmd)}`);
    }

    const { memory: publishWf } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "统一发布流程：合入主干并推送",
      trigger: "用户指令要求发布或上线时",
      summary: "盘点已完成 worktree 合入 main 并执行发布推送",
      content: "1. 盘点 worktree\n2. 合并\n3. 发布推送",
      tags: ["发布", "上线"],
      confidence: 0.93,
    });
    const { memory: newChatWf } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "通过 POST /api/chats 新建独立协作对话",
      trigger: "需要新建对话或另开新对话时",
      summary: "调用工作台 Bridge API 新建独立协作对话",
      content: "POST $WORKBENCH_BRIDGE_URL/api/chats",
      tags: ["协作对话", "新建对话"],
      confidence: 0.92,
    });
    const { memory: newChatDup } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "通过 Bridge API 自动新建独立协作对话",
      trigger: "另开独立新对话拆分主题时",
      summary: "调用 POST /api/chats 自动新建独立协作对话",
      content: "POST $WORKBENCH_BRIDGE_URL/api/chats",
      tags: ["协作对话", "新建对话"],
      confidence: 0.9,
    });
    store.createMemory({
      kind: "preference",
      scope: "global",
      title: "置顶全局偏好不应在增量模式兜底触发",
      summary: "零词法置顶项",
      content: "置顶内容",
      pinned: true,
      confidence: 0.98,
    });

    // Low-info ack skipped
    const ackRes = retrieveMemories(store, { query: "收到", incremental: true, minRelevanceScore: 0.65 });
    assert.equal(ackRes.selected.length, 0);
    assert.equal(ackRes.workflowIndex.length, 0);
    assert.equal(ackRes.diagnostics.mode, "incremental");
    assert.equal(ackRes.diagnostics.skippedReason, "low_info_query");

    // Real short command "发布" hits publishWf (and never pinned fallback)
    const pubRes = retrieveMemories(store, { query: "发布", incremental: true, minRelevanceScore: 0.65 });
    assert.deepEqual(pubRes.injectedIds, [publishWf.id]);
    assert.equal(pubRes.workflowIndex.length, 0);
    assert.ok(pubRes.promptText.includes("本轮动态召回的长期经验记忆（按当前话题增量补注）"));
    assert.equal(pubRes.diagnostics.mode, "incremental");
    assert.equal(pubRes.diagnostics.selectedCount, 1);

    // Excluding newChatWf ALSO suppresses its near-duplicate sibling newChatDup
    const dupRes = retrieveMemories(store, {
      query: "新建对话，对其他项目做升级",
      incremental: true,
      excludeIds: [newChatWf.id],
      minRelevanceScore: 0.65,
    });
    assert.ok(!dupRes.injectedIds.includes(newChatWf.id));
    assert.ok(!dupRes.injectedIds.includes(newChatDup.id));
    assert.ok(dupRes.diagnostics.deduped >= 1);

    // Repeating short "新建对话" phrase after newChatWf is excluded must NOT falsely pull in App Bug workflow
    const { memory: appBugWf } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "遇到本地 Agent Workbench App 软件 Bug 时主动新建协作对话排查并修复",
      trigger: "在任意对话中发现本地 Agent Workbench App 自身的软件代码 Bug、角色调度/卡死或 UI 缺陷时",
      summary: "切换到项目工作区新建排查对话定位根因并修复",
      content: "排查步骤",
      tags: ["bug", "排查"],
      confidence: 0.92,
    });
    const repeatRes = retrieveMemories(store, {
      query: "再新建对话处理另一个模块",
      incremental: true,
      excludeIds: [newChatWf.id, newChatDup.id],
      minRelevanceScore: 0.65,
    });
    assert.ok(!repeatRes.injectedIds.includes(appBugWf.id), "weak title-only overlap must not trigger App Bug workflow on repeated short new-chat phrase");
    assert.equal(repeatRes.selected.length, 0);
    assert.equal(repeatRes.diagnostics.skippedReason, "below_threshold");

    // Real App Bug query still hits appBugWf cleanly
    const realBugRes = retrieveMemories(store, {
      query: "遇到本地 App 软件 Bug 调度卡死了，怎么排查",
      incremental: true,
      excludeIds: [newChatWf.id, newChatDup.id],
      minRelevanceScore: 0.65,
    });
    assert.deepEqual(realBugRes.injectedIds, [appBugWf.id]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFormattedMemoryResult allocates fair per-card caps for 4 long cards + 8 catalog lines at 2400 chars and aligns includedWorkflowIds", () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    const longCards = [];
    const cardSpecs = [
      {
        title: "鉴权模块 Redis 分布式单飞锁防缓存雪崩",
        trigger: "修改 demo-repo 鉴权缓存与单飞锁并发刷新逻辑时",
        summary: "针对热点 token 缓存击穿统一使用 Redis SET NX 单飞回源锁与随机 TTL 抖动",
        content: "详细 Redis 单飞锁回源步骤、Lua 解锁脚本、超时降级策略与压测指标核对：".repeat(16),
        antiPatterns: ["禁止在鉴权热点缓存过期时裸放全量并发穿透数据库"],
        tags: ["鉴权", "redis", "singleflight"],
      },
      {
        title: "鉴权模块 PostgreSQL 连接池泄漏定位流程",
        trigger: "排查 demo-repo 鉴权服务数据库连接耗尽与 idle 事务堆积时",
        summary: "结合 pg_stat_activity 采样与连接归还审计定位未提交的鉴权事务句柄",
        content: "详细 PostgreSQL 连接池泄漏排查、statement_timeout 配置与回滚验证：".repeat(16),
        antiPatterns: ["禁止在鉴权中间件 catch 分支遗漏 client.release"],
        tags: ["鉴权", "postgres", "connection-pool"],
      },
      {
        title: "鉴权模块 gRPC 长连接超时与熔断配置约定",
        trigger: "调整 demo-repo 鉴权网关 gRPC keepalive 与重试熔断阈值时",
        summary: "为内部鉴权 RPC 配置指数退避重试上限、deadline 透传与半开熔断探活",
        content: "详细 gRPC keepalive 心跳周期、status code 分类重试与熔断指标核验：".repeat(16),
        antiPatterns: ["禁止对鉴权非幂等写接口开启无条件 gRPC 自动重试"],
        tags: ["鉴权", "grpc", "timeout"],
      },
      {
        title: "鉴权模块 OAuth 回调 CSRF state 校验规范",
        trigger: "维护 demo-repo OAuth 登录回调与 PKCE code_verifier 校验链路时",
        summary: "强制绑定会话 nonce 与一次性 state 校验并在消费后立即原子删除",
        content: "详细 OAuth state 签发、SameSite Cookie 属性、PKCE 校验与防重放审计：".repeat(16),
        antiPatterns: ["禁止在 OAuth 回调接口忽略 state 校验或复用历史 authorization_code"],
        tags: ["鉴权", "oauth", "csrf"],
      },
    ];
    for (let i = 0; i < cardSpecs.length; i++) {
      const spec = cardSpecs[i];
      const { memory } = store.createMemory({
        kind: "pitfall",
        scope: "repo",
        repoKey: "demo-repo",
        ...spec,
        confidence: 0.96 - i * 0.01,
      });
      longCards.push(memory);
    }

    const catalogTopics = [
      ["通过 POST /api/chats 新建独立协作对话", "拆分新主题另开对话时"],
      ["MR 合并前必报清单", "准备合入 MR 前"],
      ["发布流水线标准核对流程", "执行发版部署时"],
      ["数据库迁移回滚应急流程", "执行 DDL 变更前"],
      ["线上告警根因复盘模板", "定位生产异常后"],
      ["前端双主题视觉验收清单", "修改 UI 样式后"],
      ["跨仓库契约变更同步流程", "修改共享接口协议时"],
      ["性能剖析与火焰图采样流程", "排查延迟毛刺时"],
    ];
    for (const [title, trigger] of catalogTopics) {
      store.createMemory({
        kind: "workflow",
        scope: "global",
        title,
        trigger,
        content: `${title} 详细步骤`,
        confidence: 0.9,
      });
    }

    const res = retrieveMemories(store, {
      query: "排查 demo-repo 鉴权模块并发刷新死锁",
      repoKey: "demo-repo",
      role: "dev",
      maxItems: 4,
      maxWorkflowIndex: 8,
      maxChars: 2400,
    });

    // All 4 long cards fit fairly within detailBudget
    assert.equal(res.selected.length, 4);
    assert.equal(res.injectedIds.length, 4);
    assert.equal(res.diagnostics.selectedCount, 4);
    for (const card of longCards) {
      assert.ok(res.injectedIds.includes(card.id), `card ${card.id} must not be starved out`);
      assert.ok(res.promptText.includes(card.id), `promptText must render card ${card.id}`);
    }

    // Prompt obeys maxChars and workflowIndex matches exact rendered catalog entries
    assert.ok(res.promptText.length <= 2400, `promptText len ${res.promptText.length} must be <= 2400`);
    const catalogPart = res.promptText.split("【更多可用工作流目录（如需完整步骤请用 read_memory 拉取）】")[1] || "";
    const renderedWfIds = [...catalogPart.matchAll(/^- \[([^\]]+)\]/gm)].map((m) => m[1]);
    assert.deepEqual(res.workflowIndex.map((w) => w.id), renderedWfIds);
    assert.equal(res.diagnostics.workflowIndexCount, renderedWfIds.length);
    assert.ok(renderedWfIds.length >= 6, `expected most/all of 8 catalog items to fit (got ${renderedWfIds.length})`);

    // Tight maxChars drops overflow selected workflow card from injectedIds and lets it appear in catalog
    const tightDir = makeTempDir();
    try {
      const tightStore = new MemoryStore({ rootDir: tightDir, storageDir: "state/memories" });
      const { memory: wfTop } = tightStore.createMemory({
        kind: "workflow",
        scope: "global",
        title: "部署灰度集群回滚操作标准流程一",
        trigger: "灰度部署异常需要回滚时",
        content: "详细步骤一".repeat(80),
        tags: ["部署", "灰度"],
        confidence: 0.96,
      });
      const { memory: wfDropped } = tightStore.createMemory({
        kind: "workflow",
        scope: "global",
        title: "部署灰度集群核验检查标准流程二",
        trigger: "灰度部署完成后核验时",
        content: "详细步骤二".repeat(80),
        tags: ["部署", "灰度"],
        confidence: 0.92,
      });
      const tightRes = retrieveMemories(tightStore, {
        query: "部署 灰度 集群",
        role: "dev",
        maxItems: 2,
        maxWorkflowIndex: 4,
        maxChars: 520,
      });
      assert.equal(tightRes.selected.length, 1);
      assert.equal(tightRes.injectedIds[0], wfTop.id);
      assert.ok(!tightRes.injectedIds.includes(wfDropped.id), "dropped card must not enter injectedIds");
      const tightCatalogIds = tightRes.workflowIndex.map((w) => w.id);
      assert.ok(tightRes.promptText.length <= 520);
      assert.equal(tightRes.diagnostics.workflowIndexCount, tightCatalogIds.length);
      if (tightCatalogIds.length > 0) {
        assert.ok(tightCatalogIds.includes(wfDropped.id), "dropped workflow should fall back into catalog");
        assert.ok(tightRes.promptText.includes(wfDropped.id));
      }
    } finally {
      fs.rmSync(tightDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
