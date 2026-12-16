import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryStore } from "../src/memory-store.mjs";
import {
  computeLexicalRelevance,
  extractHybridTokens,
  resolveChatRepoKey,
  retrieveMemories,
  scoreMemoryEntry,
} from "../src/memory-retriever.mjs";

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
