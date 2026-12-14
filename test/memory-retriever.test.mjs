import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MemoryStore } from "../src/memory-store.mjs";
import { extractHybridTokens, resolveChatRepoKey, retrieveMemories, scoreMemoryEntry } from "../src/memory-retriever.mjs";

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

  // Extra global workflows (to test progressive disclosure workflowIndex when maxItems=2)
  const { memory: extraWf } = store.createMemory({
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

  // Progressive disclosure puts extra workflow in workflowIndex
  assert.equal(res.workflowIndex.length, 1);
  assert.equal(res.workflowIndex[0].id, extraWf.id);
  assert.ok(res.promptText.includes("更多可用工作流目录"));
  assert.ok(res.promptText.includes(extraWf.id));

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
