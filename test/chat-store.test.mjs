import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CHAT_STORE_VERSION,
  ChatStore,
  buildChatIndexEntry,
  compareChatsDesc,
  getChatFileName,
  sanitizeChatId,
  writeJsonAtomic,
  writeJsonAtomicAsync,
} from "../src/chat-store.mjs";

function makeTempDir(prefix = "workbench-chat-store-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  const logs = [];
  const warns = [];
  return {
    logs,
    warns,
    log(msg) {
      logs.push(String(msg));
    },
    warn(msg) {
      warns.push(String(msg));
    },
  };
}

function makeSampleChat(overrides = {}) {
  const now = overrides.updatedAt ?? 1796783934475;
  const id = overrides.id ?? "chat_1796783934475_2";
  return {
    id,
    title: overrides.title ?? "测试协作对话",
    status: overrides.status ?? "active",
    defaultCwd: overrides.defaultCwd ?? "/workspace/demo-repo",
    previewDomain: overrides.previewDomain ?? "demo.localhost",
    worktree: overrides.worktree ?? null,
    linkedChannel: overrides.linkedChannel ?? null,
    unreadCount: overrides.unreadCount ?? 1,
    createdAt: overrides.createdAt ?? now - 10_000,
    updatedAt: now,
    members: overrides.members ?? [
      { id: "mem_1", role: "moderator", label: "主管理", roleTag: "主管理", status: "idle" },
      { id: "mem_2", role: "dev", label: "研发", roleTag: "研发", status: "idle" },
    ],
    timeline: overrides.timeline ?? [
      {
        id: "msg_1",
        ts: now - 5000,
        kind: "owner",
        sender: { memberId: "owner", role: "owner", label: "我", roleTag: "" },
        text: "请帮我拆分存储模块",
        attachments: [],
        workLog: [],
        meta: {},
      },
      {
        id: "msg_2",
        ts: now,
        kind: "member",
        sender: { memberId: "mem_2", role: "dev", label: "研发", roleTag: "研发" },
        text: "已完成按会话拆文件存储",
        attachments: [],
        workLog: [],
        meta: {},
      },
    ],
    resources: overrides.resources ?? [
      { id: "res_1", kind: "doc", title: "架构设计", path: "/workspace/demo-repo/design.md" },
    ],
  };
}

test("empty store reports hasPersistedData=false and loadAll returns empty state", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const statePath = path.join(tmpDir, "state", "chats.json");
  const store = new ChatStore({ statePath, logger: makeSilentLogger() });

  assert.equal(store.statePath, path.resolve(statePath));
  assert.equal(store.chatsDir, path.join(tmpDir, "state", "chats"));
  assert.equal(store.indexPath, path.join(tmpDir, "state", "chats", "index.json"));
  assert.equal(store.hasPersistedData(), false);

  const result = store.loadAll();
  assert.deepEqual(result, {
    chats: [],
    migratedFromMonolithic: false,
    warnings: [],
  });
  assert.equal(store.hasPersistedData(), false);
});

test("incremental saveChat writes only target chat file and lightweight index.json without rewriting sibling chats", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const logger = makeSilentLogger();
  const statePath = path.join(tmpDir, "state", "chats.json");
  const store = new ChatStore({ statePath, logger });

  const chat1 = makeSampleChat({ id: "chat_1796783934475_1", title: "对话一", updatedAt: 1000 });
  const chat2 = makeSampleChat({
    id: "chat_1796783934475_2",
    title: "对话二",
    updatedAt: 2000,
    unreadCount: 3,
  });

  store.saveChat(chat1);
  store.saveChat(chat2);

  assert.equal(store.hasPersistedData(), true);

  const file1 = store.getChatFilePath(chat1.id);
  const file2 = store.getChatFilePath(chat2.id);
  assert.equal(path.basename(file1), "chat_1796783934475_1.json");
  assert.equal(path.basename(file2), "chat_1796783934475_2.json");

  // Backdate chat2 file mtime to verify it is NOT rewritten when chat1 is updated
  const pastDate = new Date("2025-01-01T00:00:00.000Z");
  fs.utimesSync(file2, pastDate, pastDate);
  const stat2Before = fs.statSync(file2);
  const raw2Before = fs.readFileSync(file2, "utf8");

  // Mutate chat1 and save incrementally
  const updatedChat1 = {
    ...chat1,
    title: "对话一（已更新）",
    updatedAt: 5000,
    timeline: [
      ...chat1.timeline,
      { id: "msg_3", ts: 5000, kind: "owner", text: "追加一条消息", attachments: [], workLog: [], meta: {} },
    ],
  };
  store.saveChat(updatedChat1);

  const stat2After = fs.statSync(file2);
  const raw2After = fs.readFileSync(file2, "utf8");
  assert.equal(stat2After.mtimeMs, stat2Before.mtimeMs, "untouched sibling chat mtime must not change");
  assert.equal(stat2After.ino, stat2Before.ino, "untouched sibling chat inode must not change");
  assert.equal(raw2After, raw2Before, "untouched sibling chat content must not change");

  // Verify chat1 file has updated payload
  const readBack1 = store.readChatFile(chat1.id);
  assert.equal(readBack1.title, "对话一（已更新）");
  assert.equal(readBack1.timeline.length, 3);

  // Verify lightweight index.json schema (version 3, sorted by updatedAt desc, no timeline/resources)
  const index = JSON.parse(fs.readFileSync(store.indexPath, "utf8"));
  assert.equal(index.version, CHAT_STORE_VERSION);
  assert.equal(typeof index.updatedAt, "number");
  assert.equal(index.chats.length, 2);
  assert.deepEqual(
    index.chats.map((c) => c.id),
    ["chat_1796783934475_1", "chat_1796783934475_2"],
  );
  assert.deepEqual(index.chats[0], {
    id: "chat_1796783934475_1",
    title: "对话一（已更新）",
    status: "active",
    updatedAt: 5000,
    createdAt: chat1.createdAt,
    previewDomain: chat1.previewDomain,
    defaultCwd: chat1.defaultCwd,
    memberCount: 2,
    messageCount: 3,
    unreadCount: 1,
    fileName: "chat_1796783934475_1.json",
  });
  assert.equal("timeline" in index.chats[0], false);
  assert.equal("resources" in index.chats[0], false);
  assert.equal("members" in index.chats[0], false);

  // Verify a fresh ChatStore calling saveChat without loadAll preserves existing index entries
  const coldStore = new ChatStore({ statePath, logger });
  const chat3 = makeSampleChat({ id: "chat_1796783934475_3", title: "对话三", updatedAt: 6000 });
  coldStore.saveChat(chat3);

  const indexAfterColdSave = JSON.parse(fs.readFileSync(store.indexPath, "utf8"));
  assert.deepEqual(
    indexAfterColdSave.chats.map((c) => c.id),
    ["chat_1796783934475_3", "chat_1796783934475_1", "chat_1796783934475_2"],
  );
});

test("deleteChat removes only target chat file and updates index.json", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const statePath = path.join(tmpDir, "state", "chats.json");
  const store = new ChatStore({ statePath, logger: makeSilentLogger() });

  // Deleting on brand-new empty store should not fabricate index.json
  assert.equal(store.deleteChat("chat_missing"), false);
  assert.equal(store.hasPersistedData(), false);

  const chat1 = makeSampleChat({ id: "chat_keep", title: "保留", updatedAt: 1000 });
  const chat2 = makeSampleChat({ id: "chat_remove", title: "删除", updatedAt: 2000 });
  store.saveChat(chat1);
  store.saveChat(chat2);

  const keepFile = store.getChatFilePath(chat1.id);
  const removeFile = store.getChatFilePath(chat2.id);
  assert.equal(fs.existsSync(keepFile), true);
  assert.equal(fs.existsSync(removeFile), true);

  const removed = store.deleteChat(chat2.id);
  assert.equal(removed, true);
  assert.equal(fs.existsSync(removeFile), false);
  assert.equal(fs.existsSync(keepFile), true);
  assert.equal(store.readChatFile(chat2.id), null);
  assert.equal(store.readChatFile(chat1.id)?.title, "保留");

  const index = JSON.parse(fs.readFileSync(store.indexPath, "utf8"));
  assert.deepEqual(
    index.chats.map((c) => c.id),
    ["chat_keep"],
  );
});

test("saveAll writes all chats and only prunes orphan files when pruneOrphans=true", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const statePath = path.join(tmpDir, "state", "chats.json");
  const store = new ChatStore({ statePath, logger: makeSilentLogger() });

  const c1 = makeSampleChat({ id: "chat_1", updatedAt: 1000 });
  const c2 = makeSampleChat({ id: "chat_2", updatedAt: 2000 });
  const c3 = makeSampleChat({ id: "chat_3", updatedAt: 3000 });

  store.saveAll([c1, c2, c3]);
  assert.equal(fs.existsSync(store.getChatFilePath("chat_3")), true);

  // Default pruneOrphans=false keeps chat_3.json on disk safely
  const resDefault = store.saveAll([c1, c2]);
  assert.deepEqual(resDefault, { count: 2, prunedCount: 0 });
  assert.equal(fs.existsSync(store.getChatFilePath("chat_3")), true);

  // Explicit pruneOrphans=true removes orphan chat_3.json and chat_2.json
  const resPrune = store.saveAll([c1], { pruneOrphans: true });
  assert.deepEqual(resPrune, { count: 1, prunedCount: 2 });
  assert.equal(fs.existsSync(store.getChatFilePath("chat_1")), true);
  assert.equal(fs.existsSync(store.getChatFilePath("chat_2")), false);
  assert.equal(fs.existsSync(store.getChatFilePath("chat_3")), false);
});

test("seamless migration from monolithic state/chats.json preserves active and archived chats and creates .bak", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const stateDir = path.join(tmpDir, "state");
  const statePath = path.join(stateDir, "chats.json");
  fs.mkdirSync(stateDir, { recursive: true });

  const activeChat = makeSampleChat({
    id: "chat_active_1",
    title: "进行中会话",
    status: "active",
    updatedAt: 4000,
    linkedChannel: { groupId: "grp_1", title: "研发群" },
  });
  const archivedChat = makeSampleChat({
    id: "chat_archived_2",
    title: "历史已归档会话",
    status: "archived",
    updatedAt: 2500,
    unreadCount: 0,
    worktree: { worktreePath: "/tmp/wt-old", branch: "feat/old" },
  });

  const legacyPayload = {
    version: 2,
    chats: [archivedChat, activeChat],
  };
  fs.writeFileSync(statePath, JSON.stringify(legacyPayload, null, 2) + "\n", "utf8");

  const logger = makeSilentLogger();
  const store = new ChatStore({ statePath, logger });
  assert.equal(store.hasPersistedData(), true);

  const firstLoad = store.loadAll();
  assert.equal(firstLoad.migratedFromMonolithic, true);
  assert.deepEqual(firstLoad.warnings, []);
  assert.equal(firstLoad.chats.length, 2);
  assert.deepEqual(
    firstLoad.chats.map((c) => c.id),
    ["chat_active_1", "chat_archived_2"],
  );
  assert.equal(firstLoad.chats[0].status, "active");
  assert.deepEqual(firstLoad.chats[0].linkedChannel, { groupId: "grp_1", title: "研发群" });
  assert.equal(firstLoad.chats[1].status, "archived");
  assert.deepEqual(firstLoad.chats[1].worktree, { worktreePath: "/tmp/wt-old", branch: "feat/old" });

  // Verify monolithic statePath was backed up to .bak and removed as active store
  assert.equal(fs.existsSync(statePath), false);
  assert.equal(fs.existsSync(`${statePath}.bak`), true);
  const bakContent = JSON.parse(fs.readFileSync(`${statePath}.bak`, "utf8"));
  assert.equal(bakContent.chats.length, 2);

  // Verify per-chat files and lightweight index.json exist
  assert.equal(fs.existsSync(store.getChatFilePath("chat_active_1")), true);
  assert.equal(fs.existsSync(store.getChatFilePath("chat_archived_2")), true);
  const index = JSON.parse(fs.readFileSync(store.indexPath, "utf8"));
  assert.equal(index.version, 3);
  assert.deepEqual(
    index.chats.map((c) => ({ id: c.id, status: c.status })),
    [
      { id: "chat_active_1", status: "active" },
      { id: "chat_archived_2", status: "archived" },
    ],
  );

  // Backdate index.json mtime and reload with a brand new store to verify clean load from chats/ without rewriting index
  const pastDate = new Date("2025-02-02T00:00:00.000Z");
  fs.utimesSync(store.indexPath, pastDate, pastDate);
  const indexMtimeBefore = fs.statSync(store.indexPath).mtimeMs;

  const reloadedStore = new ChatStore({ statePath, logger });
  const secondLoad = reloadedStore.loadAll();
  assert.equal(secondLoad.migratedFromMonolithic, false);
  assert.deepEqual(secondLoad.warnings, []);
  assert.equal(secondLoad.chats.length, 2);
  assert.equal(secondLoad.chats[1].status, "archived");
  assert.equal(fs.statSync(store.indexPath).mtimeMs, indexMtimeBefore, "clean loadAll should not rewrite index.json");
});

test("migration preserves pre-existing .bak file by creating timestamped .migrated.<ts>.bak", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const stateDir = path.join(tmpDir, "state");
  const statePath = path.join(stateDir, "chats.json");
  const existingBak = `${statePath}.bak`;
  fs.mkdirSync(stateDir, { recursive: true });

  fs.writeFileSync(existingBak, JSON.stringify({ sentinel: "original-backup" }), "utf8");
  fs.writeFileSync(
    statePath,
    JSON.stringify({ version: 2, chats: [makeSampleChat({ id: "chat_m1", updatedAt: 999 })] }),
    "utf8",
  );

  const store = new ChatStore({ statePath, logger: makeSilentLogger() });
  const res = store.loadAll();
  assert.equal(res.migratedFromMonolithic, true);
  assert.equal(res.chats.length, 1);
  assert.equal(fs.existsSync(statePath), false);

  // Original .bak must be untouched
  assert.deepEqual(JSON.parse(fs.readFileSync(existingBak, "utf8")), { sentinel: "original-backup" });

  // A timestamped backup file must exist in stateDir
  const migratedBaks = fs
    .readdirSync(stateDir)
    .filter((f) => f.startsWith("chats.json.migrated.") && f.endsWith(".bak"));
  assert.equal(migratedBaks.length, 1);
  const movedRaw = JSON.parse(fs.readFileSync(path.join(stateDir, migratedBaks[0]), "utf8"));
  assert.equal(movedRaw.chats[0].id, "chat_m1");
});

test("corrupt or missing index.json self-heals by scanning chats/*.json and ignores temp files", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const statePath = path.join(tmpDir, "state", "chats.json");
  const logger = makeSilentLogger();
  const store = new ChatStore({ statePath, logger });

  const c1 = makeSampleChat({ id: "chat_alpha", title: "Alpha", updatedAt: 1000 });
  const c2 = makeSampleChat({ id: "chat_beta", title: "Beta", updatedAt: 3000 });
  store.saveChat(c1);
  store.saveChat(c2);

  // Drop stray temporary files that must be ignored
  fs.writeFileSync(path.join(store.chatsDir, "chat_beta.json.tmp.9999.abcdef"), "{ partial", "utf8");
  fs.writeFileSync(path.join(store.chatsDir, "stray.tmp.json"), "{ partial", "utf8");

  // Corrupt index.json
  fs.writeFileSync(store.indexPath, '{"version": 3, "chats": [BROKEN', "utf8");

  const recoveredStore = new ChatStore({ statePath, logger });
  const res = recoveredStore.loadAll();
  assert.equal(res.migratedFromMonolithic, false);
  assert.equal(res.chats.length, 2);
  assert.deepEqual(
    res.chats.map((c) => c.id),
    ["chat_beta", "chat_alpha"],
  );
  assert.ok(res.warnings.length >= 1, "expected warning for corrupted index.json");

  // index.json should now be rebuilt and valid
  const rebuiltIndex = JSON.parse(fs.readFileSync(store.indexPath, "utf8"));
  assert.equal(rebuiltIndex.version, 3);
  assert.deepEqual(
    rebuiltIndex.chats.map((c) => c.id),
    ["chat_beta", "chat_alpha"],
  );

  // Also test missing index.json + unindexed chat file self-healing
  fs.unlinkSync(store.indexPath);
  const c3 = makeSampleChat({ id: "chat_gamma", title: "Gamma", updatedAt: 5000 });
  fs.writeFileSync(store.getChatFilePath("chat_gamma"), JSON.stringify(c3, null, 2), "utf8");

  const healedStore = new ChatStore({ statePath, logger });
  const res2 = healedStore.loadAll();
  assert.deepEqual(
    res2.chats.map((c) => c.id),
    ["chat_gamma", "chat_beta", "chat_alpha"],
  );
  assert.equal(fs.existsSync(store.indexPath), true);

  // Test lagging index.json (valid index missing a newly dropped chat file)
  const c4 = makeSampleChat({ id: "chat_delta", title: "Delta", updatedAt: 7000 });
  fs.writeFileSync(store.getChatFilePath("chat_delta"), JSON.stringify(c4, null, 2), "utf8");

  const lagStore = new ChatStore({ statePath, logger });
  const res3 = lagStore.loadAll();
  assert.deepEqual(
    res3.chats.map((c) => c.id),
    ["chat_delta", "chat_gamma", "chat_beta", "chat_alpha"],
  );
  assert.ok(res3.warnings.some((w) => w.includes("chat_delta.json")));
  const healedIndex = JSON.parse(fs.readFileSync(store.indexPath, "utf8"));
  assert.equal(healedIndex.chats[0].id, "chat_delta");
});

test("corrupt single chat file logs warning and skips it without blocking other chats", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const statePath = path.join(tmpDir, "state", "chats.json");
  const logger = makeSilentLogger();
  const store = new ChatStore({ statePath, logger });

  const good1 = makeSampleChat({ id: "chat_good_1", title: "Good 1", updatedAt: 1000 });
  const bad = makeSampleChat({ id: "chat_corrupt", title: "Will Corrupt", updatedAt: 2000 });
  const good2 = makeSampleChat({ id: "chat_good_2", title: "Good 2", updatedAt: 3000 });

  store.saveAll([good1, bad, good2]);

  // Corrupt chat_corrupt.json on disk
  const corruptPath = store.getChatFilePath("chat_corrupt");
  fs.writeFileSync(corruptPath, "{ invalid json !!!", "utf8");

  const freshStore = new ChatStore({ statePath, logger });
  const res = freshStore.loadAll();

  assert.equal(res.migratedFromMonolithic, false);
  assert.deepEqual(
    res.chats.map((c) => c.id),
    ["chat_good_2", "chat_good_1"],
  );
  assert.ok(res.warnings.some((w) => w.includes("chat_corrupt.json")));
  assert.ok(logger.warns.some((w) => w.includes("chat_corrupt.json")));

  // Corrupt file is preserved on disk for manual recovery, and readChatFile returns null safely
  assert.equal(fs.existsSync(corruptPath), true);
  assert.equal(freshStore.readChatFile("chat_corrupt"), null);
  assert.equal(freshStore.readChatFile("chat_good_1")?.title, "Good 1");
});

test("path traversal and unsafe chatId sanitization stays strictly inside chatsDir", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const statePath = path.join(tmpDir, "state", "chats.json");
  const store = new ChatStore({ statePath, logger: makeSilentLogger() });

  // Place sentinel file in parent directory to verify nothing ever escapes chatsDir
  const parentSentinel = path.join(tmpDir, "state", "secret.json");
  fs.mkdirSync(path.dirname(parentSentinel), { recursive: true });
  fs.writeFileSync(parentSentinel, JSON.stringify({ id: "secret", title: "DO NOT TOUCH" }), "utf8");

  // Normal ID is preserved verbatim
  assert.equal(sanitizeChatId("chat_1796783934475_2"), "chat_1796783934475_2");
  assert.equal(getChatFileName("chat_1796783934475_2"), "chat_1796783934475_2.json");
  assert.equal(
    store.getChatFilePath("chat_1796783934475_2"),
    path.join(store.chatsDir, "chat_1796783934475_2.json"),
  );

  // Empty / non-string IDs throw
  assert.throws(() => sanitizeChatId(""));
  assert.throws(() => sanitizeChatId("   "));
  assert.throws(() => sanitizeChatId(null));
  assert.throws(() => sanitizeChatId(undefined));

  // Traversal & unsafe inputs are safely contained inside chatsDir and avoid collisions
  const unsafeIds = [
    "../secret",
    "../../../etc/passwd",
    "foo/bar",
    "foo\\bar",
    "chat\0evil",
    "..",
    ".",
    "index",
    "INDEX",
    "foo.tmp.123",
    "对话/包含中文与空格 1",
    "a".repeat(250),
  ];

  const resolvedPaths = new Set();
  for (const id of unsafeIds) {
    const p = store.getChatFilePath(id);
    const rel = path.relative(store.chatsDir, p);
    assert.equal(path.dirname(p), store.chatsDir, `path for ${JSON.stringify(id)} must stay directly inside chatsDir`);
    assert.equal(rel.startsWith(".."), false);
    assert.equal(path.isAbsolute(rel), false);
    assert.equal(rel.includes(path.sep), false);
    assert.notEqual(path.basename(p).toLowerCase(), "index.json");
    assert.equal(path.basename(p).includes("\0"), false);
    assert.equal(path.basename(p).toLowerCase().includes(".tmp"), false);
    assert.equal(resolvedPaths.has(p.toLowerCase()), false, `collision detected for ${JSON.stringify(id)}`);
    resolvedPaths.add(p.toLowerCase());
  }

  // Saving & deleting a traversal-looking ID must not touch parentSentinel
  store.saveChat(makeSampleChat({ id: "../secret", title: "Tricky ID", updatedAt: 4200 }));
  assert.deepEqual(JSON.parse(fs.readFileSync(parentSentinel, "utf8")), {
    id: "secret",
    title: "DO NOT TOUCH",
  });
  assert.equal(store.readChatFile("../secret")?.title, "Tricky ID");
  assert.equal(store.deleteChat("../secret"), true);
  assert.equal(fs.existsSync(parentSentinel), true);

  // Tampered index.json with traversal fileName is rejected safely during loadAll
  const logger = makeSilentLogger();
  const safeStore = new ChatStore({ statePath, logger });
  fs.mkdirSync(safeStore.chatsDir, { recursive: true });
  fs.writeFileSync(
    safeStore.indexPath,
    JSON.stringify({
      version: 3,
      updatedAt: Date.now(),
      chats: [
        {
          id: "escaped",
          title: "Escaped",
          status: "active",
          updatedAt: 9999,
          createdAt: 1,
          previewDomain: "",
          defaultCwd: "",
          memberCount: 0,
          messageCount: 0,
          unreadCount: 0,
          fileName: "../secret.json",
        },
      ],
    }),
    "utf8",
  );
  const res = safeStore.loadAll();
  assert.equal(res.chats.length, 0, "tampered traversal fileName must never be loaded");
  assert.ok(res.warnings.some((w) => w.includes("unsafe")));
});

test("writeJsonAtomic cleans up temp files on rename error and leaves no temp files on success", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const okFile = path.join(tmpDir, "ok.json");
  writeJsonAtomic(okFile, { hello: "world" });
  assert.deepEqual(JSON.parse(fs.readFileSync(okFile, "utf8")), { hello: "world" });
  assert.deepEqual(
    fs.readdirSync(tmpDir).filter((f) => f.includes(".tmp.")),
    [],
  );

  // Create a directory at target path so fs.renameSync throws EISDIR/EPERM
  const dirTarget = path.join(tmpDir, "blocked-target.json");
  fs.mkdirSync(dirTarget);
  assert.throws(() => writeJsonAtomic(dirTarget, { shouldFail: true }));
  assert.deepEqual(
    fs.readdirSync(tmpDir).filter((f) => f.includes(".tmp.")),
    [],
    "temp file must be cleaned up after failed atomic write",
  );
});

test("buildChatIndexEntry computes defaults and lightweight metadata accurately", () => {
  const entry = buildChatIndexEntry({
    id: "chat_meta_1",
    title: "Meta Test",
    status: "archived",
    updatedAt: 555,
    createdAt: 111,
    previewDomain: "meta.localhost",
    defaultCwd: "/repo",
    members: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
    timeline: [{ id: "t1" }, { id: "t2" }],
    unreadCount: 0,
    resources: [{ id: "r1" }],
  });

  assert.deepEqual(entry, {
    id: "chat_meta_1",
    title: "Meta Test",
    status: "archived",
    updatedAt: 555,
    createdAt: 111,
    previewDomain: "meta.localhost",
    defaultCwd: "/repo",
    memberCount: 3,
    messageCount: 2,
    unreadCount: 0,
    fileName: "chat_meta_1.json",
  });
});

test("saveChat skips rewriting unchanged index.json; scheduleSaveChat coalesces writes and deleteChat prevents resurrection", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new ChatStore({
    statePath: path.join(tmpDir, "state", "chats.json"),
    logger: makeSilentLogger(),
  });

  const chat = makeSampleChat({ id: "chat_coalesce_1", title: "Coalesce Test", updatedAt: 5000 });
  store.saveChat(chat);

  // Backdate index.json mtime, then save with identical index metadata (e.g. live checkpoint progress)
  const pastDate = new Date("2025-02-01T00:00:00.000Z");
  fs.utimesSync(store.indexPath, pastDate, pastDate);
  const idxStatBefore = fs.statSync(store.indexPath);

  const sameMetaChat = {
    ...chat,
    timeline: [...chat.timeline],
    members: [...chat.members],
  };
  store.saveChat(sameMetaChat);
  const idxStatAfter = fs.statSync(store.indexPath);
  assert.equal(idxStatAfter.mtimeMs, idxStatBefore.mtimeMs, "unchanged index metadata must skip index.json rewrite");
  assert.equal(idxStatAfter.ino, idxStatBefore.ino, "unchanged index metadata must keep same index.json inode");

  // scheduleSaveChat coalesces bursts and persists latest state on flush()
  for (let i = 1; i <= 10; i++) {
    store.scheduleSaveChat({ ...chat, title: `Burst v${i}`, updatedAt: 5000 + i }, { debounceMs: 80 });
  }
  await store.flush(chat.id);
  const flushed = store.readChatFile(chat.id);
  assert.equal(flushed?.title, "Burst v10");
  assert.equal(flushed?.updatedAt, 5010);

  // Deleting while a scheduled save is pending must cancel it and never resurrect the file
  const chatToDelete = makeSampleChat({ id: "chat_cancel_del", title: "Will Delete", updatedAt: 6000 });
  store.saveChat(chatToDelete);
  store.scheduleSaveChat({ ...chatToDelete, title: "Stale Scheduled", updatedAt: 6001 }, { debounceMs: 30 });
  assert.equal(store.deleteChat(chatToDelete.id), true);
  await new Promise((r) => setTimeout(r, 70));
  await store.flush();
  assert.equal(fs.existsSync(store.getChatFilePath(chatToDelete.id)), false, "deleted chat must never resurrect");
});

test("async index write and in-flight scheduleSaveChat never clobber concurrent deleteChat / saveChat / flushSync", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new ChatStore({
    statePath: path.join(tmpDir, "state", "chats.json"),
    logger: makeSilentLogger(),
  });

  const keepChat = makeSampleChat({ id: "chat_keep", title: "Keep", updatedAt: 1000 });
  const delChat = makeSampleChat({ id: "chat_del", title: "DeleteMe", updatedAt: 2000 });
  store.saveChat(keepChat);
  store.saveChat(delChat);

  const origWriteFile = fs.promises.writeFile;
  const keepAlive = setInterval(() => {}, 50);
  try {
    // Part A: Pause async index.json write mid-flight, delete chat_del synchronously, then release async write
    let releaseIdxWrite = null;
    let idxWriteStarted = null;
    const idxWriteEntered = new Promise((r) => {
      idxWriteStarted = r;
    });
    let interceptedIndex = false;
    fs.promises.writeFile = async function patchedWriteFile(filePath, ...rest) {
      if (!interceptedIndex && String(filePath).includes("index.json.tmp.")) {
        interceptedIndex = true;
        idxWriteStarted();
        await new Promise((r) => {
          releaseIdxWrite = r;
        });
      }
      return origWriteFile.call(this, filePath, ...rest);
    };

    store.scheduleSaveChat({ ...delChat, title: "DeleteMe v2", updatedAt: 2001 }, { debounceMs: 0 });
    await idxWriteEntered;

    // Concurrent sync deleteChat writes index.json while stale async index write is still mid-flight
    assert.equal(store.deleteChat("chat_del"), true);
    releaseIdxWrite();
    await store.flush();

    const idxAfterDelete = store.readIndex();
    assert.deepEqual(
      idxAfterDelete.chats.map((c) => c.id),
      ["chat_keep"],
      "stale async index write must abort and never overwrite sync deleteChat index",
    );
    assert.equal(fs.existsSync(store.getChatFilePath("chat_del")), false);

    // Part B: Pause in-flight chat write, run flushSync (shutdown) + newer saveChat, then release stale async write
    let releaseChatWrite = null;
    let chatWriteStarted = null;
    const chatWriteEntered = new Promise((r) => {
      chatWriteStarted = r;
    });
    let interceptedChat = false;
    fs.promises.writeFile = async function patchedChatWrite(filePath, ...rest) {
      if (!interceptedChat && String(filePath).includes("chat_keep.json.tmp.")) {
        interceptedChat = true;
        chatWriteStarted();
        await new Promise((r) => {
          releaseChatWrite = r;
        });
      }
      return origWriteFile.call(this, filePath, ...rest);
    };

    store.scheduleSaveChat({ ...keepChat, title: "InFlightLatest", updatedAt: 3000 }, { debounceMs: 0 });
    await chatWriteEntered;

    // flushSync must flush in-flight chat synchronously before async write finishes
    store.flushSync();
    assert.equal(store.readChatFile("chat_keep")?.title, "InFlightLatest");

    // A newer sync saveChat must not be clobbered when the paused older async write finishes
    store.saveChat({ ...keepChat, title: "PostFlushNewest", updatedAt: 4000 });
    releaseChatWrite();
    await store.flush();
    assert.equal(store.readChatFile("chat_keep")?.title, "PostFlushNewest");
    assert.equal(typeof writeJsonAtomicAsync, "function");
  } finally {
    clearInterval(keepAlive);
    fs.promises.writeFile = origWriteFile;
  }
});

test("ChatStore persists pinned/pinnedAt in compact index, sorts pinned first, and detects pin-only changes", (t) => {
  const tmpDir = makeTempDir("workbench-chat-store-pin-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new ChatStore({
    statePath: path.join(tmpDir, "state", "chats.json"),
    logger: makeSilentLogger(),
  });

  // Unpinned index entry omits pinned/pinnedAt for compactness
  const unpinnedEntry = buildChatIndexEntry({
    ...makeSampleChat({ id: "chat_u", updatedAt: 1000 }),
    pinned: false,
    pinnedAt: 0,
  });
  assert.equal("pinned" in unpinnedEntry, false);
  assert.equal("pinnedAt" in unpinnedEntry, false);

  // Pinned index entry includes pinned and pinnedAt
  const pinnedEntry = buildChatIndexEntry({
    ...makeSampleChat({ id: "chat_p", updatedAt: 1000 }),
    pinned: true,
    pinnedAt: 5000,
  });
  assert.equal(pinnedEntry.pinned, true);
  assert.equal(pinnedEntry.pinnedAt, 5000);

  // compareChatsDesc: pinned before unpinned, multiple pinned by pinnedAt || updatedAt desc, unpinned by updatedAt desc
  const ordered = [
    { id: "u_new", updatedAt: 9000, createdAt: 1 },
    { id: "u_old", updatedAt: 2000, createdAt: 1 },
    { id: "p_early", pinned: true, pinnedAt: 3000, updatedAt: 8000, createdAt: 1 },
    { id: "p_fallback", pinned: true, pinnedAt: 0, updatedAt: 4000, createdAt: 1 },
    { id: "p_latest", pinned: true, pinnedAt: 6000, updatedAt: 1000, createdAt: 1 },
  ].sort(compareChatsDesc);
  assert.deepEqual(
    ordered.map((c) => c.id),
    ["p_latest", "p_fallback", "p_early", "u_new", "u_old"],
  );

  // Persist unpinned chats first
  const chatA = makeSampleChat({ id: "chat_a", title: "A", updatedAt: 1000, createdAt: 1000 });
  const chatB = makeSampleChat({ id: "chat_b", title: "B", updatedAt: 3000, createdAt: 2000 });
  const chatC = makeSampleChat({ id: "chat_c", title: "C", updatedAt: 2000, createdAt: 1500 });
  store.saveChat(chatA);
  store.saveChat(chatB);
  store.saveChat(chatC);
  assert.deepEqual(
    store.getIndexEntries().map((e) => e.id),
    ["chat_b", "chat_c", "chat_a"],
  );

  // Pin chat_a WITHOUT changing updatedAt -> index.json must still rewrite and move chat_a to top
  const pastDate = new Date("2025-02-01T00:00:00.000Z");
  fs.utimesSync(store.indexPath, pastDate, pastDate);
  const mtimeBeforePin = fs.statSync(store.indexPath).mtimeMs;

  store.saveChat({ ...chatA, pinned: true, pinnedAt: 5000 });
  assert.notEqual(fs.statSync(store.indexPath).mtimeMs, mtimeBeforePin, "pin change must update index.json");
  assert.deepEqual(
    store.getIndexEntries().map((e) => e.id),
    ["chat_a", "chat_b", "chat_c"],
  );

  // Pin chat_c later -> chat_c precedes chat_a
  store.saveChat({ ...chatC, pinned: true, pinnedAt: 6000 });
  const persistedIndex = store.readIndex();
  assert.deepEqual(
    persistedIndex.chats.map((e) => e.id),
    ["chat_c", "chat_a", "chat_b"],
  );
  assert.equal(persistedIndex.chats[0].pinned, true);
  assert.equal(persistedIndex.chats[0].pinnedAt, 6000);
  assert.equal("pinned" in persistedIndex.chats[2], false, "unpinned entry remains compact");

  // Reload in fresh ChatStore preserves pinned order without unnecessary rewrite
  const reloadedStore = new ChatStore({
    statePath: path.join(tmpDir, "state", "chats.json"),
    logger: makeSilentLogger(),
  });
  const loaded = reloadedStore.loadAll();
  assert.deepEqual(
    loaded.chats.map((c) => c.id),
    ["chat_c", "chat_a", "chat_b"],
  );

  // Simulate legacy index.json missing pinned metadata while disk chat file has pinned: true -> loadAll self-heals
  const staleIndex = reloadedStore.readIndex();
  delete staleIndex.chats[0].pinned;
  delete staleIndex.chats[0].pinnedAt;
  fs.writeFileSync(reloadedStore.indexPath, JSON.stringify(staleIndex), "utf8");
  const healedStore = new ChatStore({
    statePath: path.join(tmpDir, "state", "chats.json"),
    logger: makeSilentLogger(),
  });
  healedStore.loadAll();
  const healedEntry = healedStore.readIndex().chats.find((e) => e.id === "chat_c");
  assert.equal(healedEntry?.pinned, true);
  assert.equal(healedEntry?.pinnedAt, 6000);

  // Unpin chat_a and chat_c -> restores updatedAt ordering and compacts index entries
  healedStore.saveChat({ ...chatA, pinned: false, pinnedAt: 0 });
  healedStore.saveChat({ ...chatC, pinned: false, pinnedAt: 0 });
  const afterUnpin = healedStore.readIndex();
  assert.deepEqual(
    afterUnpin.chats.map((e) => e.id),
    ["chat_b", "chat_c", "chat_a"],
  );
  for (const e of afterUnpin.chats) {
    assert.equal("pinned" in e, false);
    assert.equal("pinnedAt" in e, false);
  }
});
