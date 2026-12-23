import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_MEMORY_CONFIG,
  MemoryStore,
  normalizeMemoryConfig,
  normalizeRepoKey,
  sanitizeMemoryText,
} from "../src/memory-store.mjs";
import { exportMemoryToAntigravity } from "../src/memory-exporter.mjs";

function makeTempDir(prefix = "workbench-memory-store-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("sanitizeMemoryText redacts tokens, JWTs, API keys, passwords, and private keys", () => {
  const sampleJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "signature123456789"].join(".");
  const sampleApiKey = ["sk", "1234567890abcdefghijklmnop"].join("-");
  const samplePemHeader = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
  const samplePemFooter = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
  const raw = [
    "Authorization: Bearer abcdef1234567890ABCDEF",
    `jwt=${sampleJwt}`,
    `key=${sampleApiKey}`,
    "password=mySuperSecretPassword123",
    `${samplePemHeader}\nMIIEpAIBAAKCAQEA\n${samplePemFooter}`,
  ].join("\n");

  const res = sanitizeMemoryText(raw);
  assert.ok(res.redactedCount >= 5);
  assert.ok(!res.text.includes("abcdef1234567890ABCDEF"));
  assert.ok(!res.text.includes("signature123456789"));
  assert.ok(!res.text.includes(sampleApiKey));
  assert.ok(!res.text.includes("mySuperSecretPassword123"));
  assert.ok(!res.text.includes("MIIEpAIBAAKCAQEA"));
  assert.ok(res.text.includes("[REDACTED_PRIVATE_KEY]"));
});

test("normalizeRepoKey resolves repoMap paths, linked git worktrees, and worktree dir names", () => {
  const dir = makeTempDir();
  const mainRepo = path.join(dir, "example-server");
  const wtDir = path.join(dir, "state", "worktrees", "example-server-mr503-abc123");
  fs.mkdirSync(path.join(mainRepo, ".git", "worktrees", "mr503"), { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.writeFileSync(
    path.join(wtDir, ".git"),
    `gitdir: ${path.join(mainRepo, ".git", "worktrees", "mr503")}\n`,
    "utf8",
  );

  const repoMap = {
    "example-server": mainRepo,
    "example-hub": path.join(dir, "example-hub"),
  };

  assert.equal(normalizeRepoKey(path.join(mainRepo, "packages", "core"), repoMap), "example-server");
  assert.equal(normalizeRepoKey(wtDir, repoMap), "example-server");
  assert.equal(normalizeRepoKey(path.join(dir, "state", "worktrees", "demo-app-mr999"), {}), "demo-app");
  assert.equal(normalizeRepoKey("git@github.com:team/example-hub.git", repoMap), "example-hub");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("MemoryStore supports CRUD, supersede, flag, hit tracking, watermarks, and index rebuild", () => {
  const dir = makeTempDir();
  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });

  const { memory: m1, redactedCount } = store.createMemory(
    {
      kind: "workflow",
      scope: "repo",
      repoKey: "example-server",
      roles: ["dev", "qa"],
      title: "隔离预览 E2E 流程",
      trigger: "修改前端路由或接口鉴权后",
      content: "1. 使用 start_preview_server 启动\n2. 跑 browser console/network 检查\npassword=verySecretValue999",
      tags: ["e2e", "preview"],
      confidence: 0.92,
      pinned: true,
    },
    { sourceType: "manual", evidence: { chatId: "chat_1", chatTitle: "演示群" } },
  );

  assert.equal(redactedCount, 1);
  assert.ok(!m1.content.includes("verySecretValue999"));
  assert.equal(m1.version, 1);
  assert.equal(store.getStats().active, 1);

  // Record hits
  store.recordHits([m1.id]);
  assert.equal(store.getMemory(m1.id).hitCount, 1);

  // Flag downgrades active -> pending
  const flagged = store.flagMemory(m1.id, { reason: "端口脚本已更换", chatId: "chat_2", memberLabel: "研发" });
  assert.equal(flagged.status, "pending");
  assert.equal(flagged.flagCount, 1);

  // Supersede creates replacement and marks old as superseded
  const sup = store.supersedeMemory(
    m1.id,
    {
      title: "新版隔离预览 E2E 流程",
      content: "使用新命令启动隔离预览",
      status: "active",
      confidence: 0.95,
    },
    { sourceType: "auto_distill" },
  );
  assert.equal(store.getMemory(m1.id).status, "superseded");
  assert.equal(store.getMemory(m1.id).supersededBy, sup.memory.id);
  assert.equal(sup.memory.status, "active");

  // Watermarks & distill logs
  store.setWatermark("chat_1", { lastDistilledMsgId: "msg_42", lastMeaningfulCount: 8 });
  assert.equal(store.getWatermark("chat_1").lastDistilledMsgId, "msg_42");
  store.appendDistillLog({ chatId: "chat_1", ok: true, createdCount: 1 });
  assert.equal(store.getDistillLogs(10).length, 1);

  // Delete index.json and confirm store rebuilds from item files
  fs.unlinkSync(store.indexPath);
  const store2 = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
  store2.load();
  assert.equal(store2.getStats().total, 2);
  assert.equal(store2.getMemory(sup.memory.id).title, "新版隔离预览 E2E 流程");

  // Delete
  assert.equal(store2.deleteMemory(m1.id), true);
  assert.equal(store2.getMemory(m1.id), null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("exportMemoryToAntigravity previews and writes SKILL.md and managed rule blocks safely", () => {
  const dir = makeTempDir();
  const fakeHome = path.join(dir, "home");
  const fakeRepo = path.join(dir, "repos", "example-hub");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeRepo, { recursive: true });

  const workflowMem = {
    id: "mem_wf_1",
    kind: "workflow",
    scope: "global",
    repoKey: "",
    title: "PR 复审流程",
    summary: "标准 PR 复审与核准检查步骤",
    trigger: "收到 PR 评审请求时",
    content: "1. 拉取 diff\n2. 核对单测与卡点",
    antiPatterns: ["不要未查 diff 直接核准"],
    tags: ["review", "pr"],
  };

  // Dry run does not write file
  const preview = exportMemoryToAntigravity(workflowMem, {
    format: "skill",
    targetScope: "global",
    homeDir: fakeHome,
    dryRun: true,
  });
  assert.equal(preview.ok, true);
  assert.equal(fs.existsSync(preview.targetPath), false);
  assert.ok(preview.previewContent.includes("name:"));
  assert.ok(preview.previewContent.includes("PR 复审流程"));

  // Real write creates SKILL.md
  const writtenSkill = exportMemoryToAntigravity(workflowMem, {
    format: "skill",
    targetScope: "global",
    homeDir: fakeHome,
    dryRun: false,
  });
  assert.equal(fs.existsSync(writtenSkill.targetPath), true);

  // Rule export merges idempotently without erasing custom text outside managed block
  const pitfallMem = {
    id: "mem_pit_1",
    kind: "pitfall",
    scope: "repo",
    repoKey: "example-hub",
    title: "Worktree 避免直接跑全局 dev",
    summary: "会抢占全局端口",
    trigger: "启动本地预览时",
    content: "必须绑定隔离端口",
    antiPatterns: ["pnpm run dev"],
  };
  const ruleRes1 = exportMemoryToAntigravity(pitfallMem, {
    format: "rule",
    targetScope: "repo",
    repoMap: { "example-hub": fakeRepo },
    dryRun: false,
  });
  assert.ok(ruleRes1.targetPath.endsWith(path.join(".agents", "rules", "workbench-memories.md")));
  const initialRuleText = fs.readFileSync(ruleRes1.targetPath, "utf8");
  fs.writeFileSync(ruleRes1.targetPath, `${initialRuleText}\n## 手写补充\n保留这段手写内容\n`, "utf8");

  // Update same memory -> replaces only its own block and preserves hand-written text
  const ruleRes2 = exportMemoryToAntigravity(
    { ...pitfallMem, content: "必须使用 start_preview_server 绑定独立端口" },
    {
      format: "rule",
      targetScope: "repo",
      repoMap: { "example-hub": fakeRepo },
      dryRun: false,
    },
  );
  const finalRuleText = fs.readFileSync(ruleRes2.targetPath, "utf8");
  assert.ok(finalRuleText.includes("start_preview_server"));
  assert.ok(finalRuleText.includes("保留这段手写内容"));
  assert.equal(finalRuleText.match(/<!-- mem:mem_pit_1:start -->/g).length, 1);

  assert.equal(normalizeMemoryConfig({ activationMode: "invalid" }).activationMode, "auto_high_confidence");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("MemoryStore write-through cache, coalesced recordHits + flush(), and delete safety", async () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    const { memory: m1 } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "缓存与异步命中刷盘验证",
      content: "验证 hitCount 即时可见且 flush 后持久化",
    });
    const { memory: m2 } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "将被删除的条目",
      content: "删除后不应被异步 hit flush 复活",
    });

    // Fresh store reloads index, records hits before getMemory ever caches items
    const store2 = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    store2.load();
    store2.recordHits([m1.id, m2.id]);
    store2.recordHits([m1.id]);

    // Immediate read-your-writes visibility before flush
    assert.equal(store2.getMemory(m1.id).hitCount, 2);
    assert.equal(store2.getMemory(m2.id).hitCount, 1);

    // Delete m2 before flush -> must not resurrect on flush
    assert.equal(store2.deleteMemory(m2.id), true);
    store2.flush();

    // Verify durable persistence on a 3rd fresh store
    const store3 = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    store3.load();
    assert.equal(store3.getMemory(m1.id)?.hitCount, 2);
    assert.equal(store3.getMemory(m2.id), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MemoryStore flush() and setWatermark() stay durable and uncorrupted during in-flight _scheduleHitFlush", async () => {
  const dir = makeTempDir();
  const origWriteFile = fs.promises.writeFile;
  const keepAlive = setInterval(() => {}, 50);
  try {
    const store1 = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    const { memory: m1 } = store1.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "异步刷盘中关闭保护 A",
      content: "验证 in-flight hit flush 不会丢失计数",
    });
    const { memory: m2 } = store1.createMemory({
      kind: "workflow",
      scope: "global",
      title: "异步刷盘中关闭保护 B",
      content: "验证 cold read 叠加与 watermark 不被旧异步索引覆盖",
    });

    const store2 = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    store2._hitFlushDebounceMs = 5;
    store2.load();

    let releaseFirstItemWrite = null;
    let firstItemEnteredResolve = null;
    const firstItemEntered = new Promise((r) => {
      firstItemEnteredResolve = r;
    });
    let intercepted = false;
    fs.promises.writeFile = async function patchedWriteFile(filePath, ...rest) {
      if (!intercepted && String(filePath).includes(`${path.sep}items${path.sep}`) && String(filePath).includes(".tmp.")) {
        intercepted = true;
        firstItemEnteredResolve();
        await new Promise((r) => {
          releaseFirstItemWrite = r;
        });
      }
      return origWriteFile.call(this, filePath, ...rest);
    };

    store2.recordHits([m1.id, m2.id]);
    await firstItemEntered;

    // While _scheduleHitFlush is mid-flight (_dirtyHitIds cleared, _inFlightHitIds populated):
    // 1) Cold read of uncached m2 must still overlay in-flight hitCount
    assert.equal(store2.getMemory(m2.id)?.hitCount, 1);

    // 2) Concurrent setWatermark writes index.json synchronously
    store2.setWatermark("chat_wm_race", {
      lastDistilledMsgId: "msg_wm_99",
      lastMeaningfulCount: 12,
    });

    // 3) Synchronous shutdown flush() must flush in-flight hit items immediately before exit
    const flushedCount = store2.flush();
    assert.ok(flushedCount >= 2, `expected >= 2 in-flight items flushed synchronously, got ${flushedCount}`);

    // Verify immediate durability BEFORE releasing the paused async write
    const storeBeforeRelease = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    storeBeforeRelease.load();
    assert.equal(storeBeforeRelease.getMemory(m1.id)?.hitCount, 1);
    assert.equal(storeBeforeRelease.getMemory(m2.id)?.hitCount, 1);
    assert.equal(storeBeforeRelease.getWatermark("chat_wm_race")?.lastDistilledMsgId, "msg_wm_99");

    // 4) Release paused async flush; stale async write must abort without wiping watermark
    releaseFirstItemWrite();
    if (store2._hitFlushInFlight) {
      await store2._hitFlushInFlight;
    }

    const storeAfterRelease = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    storeAfterRelease.load();
    assert.equal(storeAfterRelease.getMemory(m1.id)?.hitCount, 1);
    assert.equal(storeAfterRelease.getMemory(m2.id)?.hitCount, 1);
    assert.equal(storeAfterRelease.getWatermark("chat_wm_race")?.lastDistilledMsgId, "msg_wm_99");
  } finally {
    clearInterval(keepAlive);
    fs.promises.writeFile = origWriteFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DEFAULT_MEMORY_CONFIG and normalizeMemoryConfig enforce updated defaults, incremental recall, and bounds", () => {
  assert.equal(DEFAULT_MEMORY_CONFIG.autoDistillOnBatchDone, false);
  assert.equal(DEFAULT_MEMORY_CONFIG.minDeltaMessages, 8);
  assert.equal(DEFAULT_MEMORY_CONFIG.maxInjectedMemories, 4);
  assert.equal(DEFAULT_MEMORY_CONFIG.maxInjectedWorkflowIndex, 8);
  assert.equal(DEFAULT_MEMORY_CONFIG.maxInjectedChars, 2400);
  assert.equal(DEFAULT_MEMORY_CONFIG.minRelevanceScore, 0.55);
  assert.equal(DEFAULT_MEMORY_CONFIG.enableIncrementalRecall, true);
  assert.equal(DEFAULT_MEMORY_CONFIG.incrementalMaxMemories, 2);
  assert.equal(DEFAULT_MEMORY_CONFIG.incrementalMaxChars, 900);
  assert.equal(DEFAULT_MEMORY_CONFIG.incrementalMinRelevanceScore, 0.65);

  const defaults = normalizeMemoryConfig({});
  assert.equal(defaults.autoDistillOnBatchDone, false);
  assert.equal(defaults.minDeltaMessages, 8);
  assert.equal(defaults.maxInjectedMemories, 4);
  assert.equal(defaults.maxInjectedWorkflowIndex, 8);
  assert.equal(defaults.maxInjectedChars, 2400);
  assert.equal(defaults.minRelevanceScore, 0.55);
  assert.equal(defaults.enableIncrementalRecall, true);
  assert.equal(defaults.incrementalMaxMemories, 2);
  assert.equal(defaults.incrementalMaxChars, 900);
  assert.equal(defaults.incrementalMinRelevanceScore, 0.65);

  assert.equal(normalizeMemoryConfig({ minRelevanceScore: -1 }).minRelevanceScore, 0);
  assert.equal(normalizeMemoryConfig({ minRelevanceScore: 9.9 }).minRelevanceScore, 3.0);
  assert.equal(normalizeMemoryConfig({ minRelevanceScore: 1.25 }).minRelevanceScore, 1.25);
  assert.equal(normalizeMemoryConfig({ minRelevanceScore: "not-a-num" }).minRelevanceScore, 0.55);
  assert.equal(normalizeMemoryConfig({ enableIncrementalRecall: false }).enableIncrementalRecall, false);
  assert.equal(normalizeMemoryConfig({ incrementalMaxMemories: 0 }).incrementalMaxMemories, 1);
  assert.equal(normalizeMemoryConfig({ incrementalMaxMemories: 99 }).incrementalMaxMemories, 8);
  assert.equal(normalizeMemoryConfig({ incrementalMaxChars: 50 }).incrementalMaxChars, 300);
  assert.equal(normalizeMemoryConfig({ incrementalMaxChars: 9999 }).incrementalMaxChars, 4000);
  assert.equal(normalizeMemoryConfig({ incrementalMinRelevanceScore: -1 }).incrementalMinRelevanceScore, 0);
  assert.equal(normalizeMemoryConfig({ incrementalMinRelevanceScore: 9 }).incrementalMinRelevanceScore, 3.0);
});

test("MemoryStore.batchUpdateMemories supports approve, archive, delete with single index persist", () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    const { memory: m1 } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "待审记忆 A",
      content: "内容 A",
      status: "pending",
      pinned: true,
    });
    const { memory: m2 } = store.createMemory({
      kind: "workflow",
      scope: "global",
      title: "待审记忆 B",
      content: "内容 B",
      status: "active",
      pinned: true,
    });
    store.flagMemory(m2.id, { reason: "疑似过期" });
    assert.equal(store.getMemory(m2.id).status, "pending");
    assert.equal(store.getMemory(m2.id).flagCount, 1);

    const { memory: m3 } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "将归档并删除记忆 C",
      content: "内容 C",
      pinned: true,
    });

    // Spy on _persistIndex to ensure batchUpdateMemories persists index at most once
    let persistCalls = 0;
    const origPersist = store._persistIndex.bind(store);
    store._persistIndex = () => {
      persistCalls++;
      return origPersist();
    };

    const approveRes = store.batchUpdateMemories({
      ids: [m1.id, m2.id, m1.id, "mem_nonexistent"],
      action: "approve",
    });
    assert.equal(approveRes.ok, true);
    assert.deepEqual(approveRes.updatedIds, [m1.id, m2.id]);
    assert.deepEqual(approveRes.deletedIds, []);
    assert.equal(approveRes.failed.length, 1);
    assert.equal(approveRes.failed[0].id, "mem_nonexistent");
    assert.equal(persistCalls, 1);
    assert.equal(store.getMemory(m1.id).status, "active");
    assert.equal(store.getMemory(m2.id).status, "active");
    assert.equal(store.getMemory(m2.id).flagCount, 0);
    assert.equal(store.getMemory(m2.id).lastFlagReason, "");

    persistCalls = 0;
    const archiveRes = store.batchUpdateMemories({ ids: [m2.id, m3.id], action: "archive" });
    assert.equal(archiveRes.ok, true);
    assert.deepEqual(archiveRes.updatedIds, [m2.id, m3.id]);
    assert.equal(persistCalls, 1);
    assert.equal(store.getMemory(m2.id).status, "archived");
    assert.equal(store.getMemory(m2.id).pinned, false);
    assert.equal(store.getMemory(m3.id).status, "archived");
    assert.equal(store.getMemory(m3.id).pinned, false);

    persistCalls = 0;
    const delRes = store.batchUpdateMemories({ ids: [m3.id, "mem_missing"], action: "delete" });
    assert.equal(delRes.ok, true);
    assert.deepEqual(delRes.deletedIds, [m3.id]);
    assert.equal(delRes.failed.length, 1);
    assert.equal(persistCalls, 1);
    assert.equal(store.getMemory(m3.id), null);
    assert.equal(delRes.stats.total, 2);

    assert.throws(() => store.batchUpdateMemories({ ids: [m1.id], action: "unknown" }), /Unsupported batch memory action/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MemoryStore.updateMemory preserveTagsIfEmpty protects tags and replaceAllMemories restores atomically", () => {
  const dir = makeTempDir();
  try {
    const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    const { memory: m1 } = store.createMemory({
      kind: "workflow",
      scope: "repo",
      repoKey: "example-server",
      title: "初始工作流",
      content: "步骤 1\n步骤 2",
      tags: ["deploy", "safe"],
      pinned: true,
    });
    const { memory: m2 } = store.createMemory({
      kind: "pitfall",
      scope: "global",
      title: "初始避坑",
      content: "详细根因与规避",
      tags: ["git"],
    });
    store.setWatermark("chat_keep", { lastDistilledMsgId: "msg_10", lastMeaningfulCount: 8 });

    // preserveTagsIfEmpty: true keeps existing tags when patch passes []
    const preserved = store.updateMemory(
      m1.id,
      { content: "步骤 1\n步骤 2\n步骤 3", tags: [] },
      { preserveTagsIfEmpty: true },
    );
    assert.deepEqual(preserved.memory.tags, ["deploy", "safe"]);

    // Default (preserveTagsIfEmpty: false) allows explicitly clearing tags
    const cleared = store.updateMemory(m1.id, { tags: [] });
    assert.deepEqual(cleared.memory.tags, []);

    // Restore tags and take snapshot before destructive edits
    store.updateMemory(m1.id, { tags: ["deploy", "safe"] });
    const snapshot = store.getAllMemories();
    assert.equal(snapshot.length, 2);

    // Mutate heavily: add m3, archive m1, delete m2
    const { memory: m3 } = store.createMemory({
      kind: "preference",
      scope: "global",
      title: "新增临时记忆",
      content: "回滚后应被彻底删除",
    });
    store.updateMemory(m1.id, { status: "archived", pinned: false, title: "已被改坏" });
    store.deleteMemory(m2.id);
    assert.equal(store.getStats().total, 2);
    assert.equal(store.getMemory(m2.id), null);

    // Roll back via replaceAllMemories keeping watermarks
    const revBefore = store._revision;
    const restored = store.replaceAllMemories(snapshot, { preserveWatermarks: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredCount, 2);
    assert.ok(store._revision > revBefore);

    // Verify both in-memory and cold reload from disk
    const reloaded = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
    reloaded.load();
    assert.equal(reloaded.getStats().total, 2);
    assert.equal(reloaded.getMemory(m1.id)?.status, "active");
    assert.equal(reloaded.getMemory(m1.id)?.pinned, true);
    assert.equal(reloaded.getMemory(m1.id)?.title, "初始工作流");
    assert.deepEqual(reloaded.getMemory(m1.id)?.tags, ["deploy", "safe"]);
    assert.equal(reloaded.getMemory(m2.id)?.title, "初始避坑");
    assert.equal(reloaded.getMemory(m3.id), null);
    assert.equal(fs.existsSync(path.join(store.itemsDir, `${m3.id}.json`)), false);
    assert.equal(reloaded.getWatermark("chat_keep")?.lastDistilledMsgId, "msg_10");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
