import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ChatStore } from "../src/chat-store.mjs";
import { ChatLazyLoader, DEFAULT_MAX_HOT_CHATS } from "../src/transport/chat-lazy-loader.mjs";
import {
  WORK_LOG_PREVIEW_MAX_CHARS,
  buildWorkLogPreview,
  estimateChatBytesFast,
  getMessageWorkLog,
  projectChatTailWindow,
} from "../src/transport/chat-payload-projector.mjs";
import { createUsageLedger } from "../src/usage/usage-ledger.mjs";
import {
  seedTempIndex,
  writeWorkingTreeObjectDetailed,
} from "../src/transport/checkpoint-fast-index.mjs";
import { CheckpointManager } from "../src/checkpoint-manager.mjs";
import { MemoryStore } from "../src/memory-store.mjs";
import {
  applyMemoryHygieneProposals,
  getLatestActiveBackup,
  invalidateMemoryBackupCache,
  listMemoryBackups,
  rollbackMemoryBackup,
} from "../src/memory-hygiene.mjs";
import { searchConversations } from "../src/conversation-search.mjs";
import { DeliveryJournal } from "../src/runtime/delivery-journal.mjs";

function makeTempDir(prefix = "wb-perf-storage-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

function makeChat(id, { updatedAt = 1000, title = `Chat ${id}`, pinned = false, busy = false, msgCount = 4 } = {}) {
  return {
    id,
    title,
    status: "active",
    pinned,
    pinnedAt: pinned ? updatedAt : 0,
    busy,
    createdAt: updatedAt - 100,
    updatedAt,
    defaultCwd: "/repo/demo",
    members: [{ id: "m1", role: "moderator", label: "Main", status: busy ? "busy" : "idle" }],
    timeline: Array.from({ length: msgCount }, (_, i) => ({
      id: `${id}_msg_${i}`,
      ts: updatedAt - msgCount + i,
      kind: i % 2 === 0 ? "owner" : "member",
      sender: { label: i % 2 === 0 ? "Owner" : "Dev" },
      text: `message ${i} for ${id}`,
    })),
    resources: [],
  };
}

function initGitRepo(baseDir) {
  const repoDir = path.join(baseDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  git("init");
  git("config", "user.email", "perf@example.com");
  git("config", "user.name", "Perf Test");
  for (let i = 0; i < 20; i++) {
    fs.writeFileSync(path.join(repoDir, `file-${i}.txt`), `content-${i}\n`, "utf8");
  }
  git("add", "-A");
  git("commit", "-m", "seed");
  return { repoDir, git };
}

test("ChatStore loadMetadataIndex skips full chat reads and readChatFileAsync reads asynchronously", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new ChatStore({ statePath: path.join(dir, "state", "chats.json"), logger: makeSilentLogger() });
  store.saveChat(makeChat("chat_a", { updatedAt: 2000, title: "Alpha" }));
  store.saveChat(makeChat("chat_b", { updatedAt: 3000, title: "Beta", pinned: true }));

  const coldStore = new ChatStore({ statePath: path.join(dir, "state", "chats.json"), logger: makeSilentLogger() });
  const origReadFileSync = fs.readFileSync;
  const readPaths = [];
  fs.readFileSync = function patched(filePath, ...rest) {
    readPaths.push(String(filePath));
    return origReadFileSync.call(this, filePath, ...rest);
  };
  let meta;
  try {
    meta = coldStore.loadMetadataIndex();
  } finally {
    fs.readFileSync = origReadFileSync;
  }

  assert.equal(meta.fromIndex, true);
  assert.deepEqual(meta.entries.map((e) => e.id), ["chat_b", "chat_a"]);
  assert.ok(readPaths.every((p) => p.endsWith("index.json")), `expected only index.json read, got ${JSON.stringify(readPaths)}`);

  // hasCheckpoint preserved through index.json round-trip -> loadMetadataIndex -> buildLazyChatStub
  const { buildChatIndexEntry } = await import("../src/chat-store.mjs");
  const { buildLazyChatStub } = await import("../src/transport/chat-lazy-loader.mjs");
  const cpChat = { ...makeChat("chat_cp", { updatedAt: 4000 }), checkpoint: { inFlight: { m1: { active: true } }, queues: {} } };
  store.saveChat(cpChat);
  const cpStore = new ChatStore({ statePath: path.join(dir, "state", "chats.json"), logger: makeSilentLogger() });
  const cpEntry = cpStore.loadMetadataIndex().entries.find((e) => e.id === "chat_cp");
  assert.equal(cpEntry?.hasCheckpoint, true, "loadMetadataIndex must preserve hasCheckpoint");
  assert.equal(buildLazyChatStub(cpEntry).hasCheckpoint, true, "buildLazyChatStub must preserve hasCheckpoint");
  assert.equal("hasCheckpoint" in buildChatIndexEntry({ ...cpChat, checkpoint: { inFlight: {}, queues: {} } }), false, "cleared checkpoint must not keep hasCheckpoint");

  const loadedAsync = await coldStore.readChatFileAsync("chat_a");
  assert.equal(loadedAsync?.id, "chat_a");
  assert.equal(loadedAsync?.timeline.length, 4);
  assert.equal(await coldStore.readChatFileAsync("chat_missing"), null);

  // Fallback scan when index.json is deleted
  fs.unlinkSync(coldStore.indexPath);
  const fallbackStore = new ChatStore({ statePath: path.join(dir, "state", "chats.json"), logger: makeSilentLogger() });
  const fallbackMeta = fallbackStore.loadMetadataIndex();
  assert.equal(fallbackMeta.fromIndex, false);
  assert.equal(fallbackMeta.entries.length, 3);
});

test("ChatLazyLoader enforces LRU cold eviction while protecting busy/pinned/explicit/recent chats", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new ChatStore({ statePath: path.join(dir, "state", "chats.json"), logger: makeSilentLogger() });
  assert.equal(DEFAULT_MAX_HOT_CHATS, 24);
  for (let i = 1; i <= 6; i++) {
    store.saveChat(makeChat(`c${i}`, { updatedAt: 1000 + i, pinned: i === 1, busy: i === 2 }));
  }

  const evictedEvents = [];
  const loader = new ChatLazyLoader({
    chatStore: store,
    maxHotChats: 2,
    onEvict: (chatId, stub) => evictedEvents.push({ chatId, stub: stub._lazyStub }),
  });

  const idx = loader.loadIndex();
  assert.equal(idx.entries.length, 6);
  assert.ok(idx.entries.every((e) => e._lazyStub === true));
  assert.equal(loader.getStats().hotCount, 0);
  assert.equal(loader.getStats().coldCount, 6);

  // Hydrate pinned c1, busy c2, and normal c3, c4
  const c1 = loader.ensureHydrated("c1");
  c1.pinned = true;
  const c2 = loader.ensureHydrated("c2");
  c2.busy = true;
  loader.ensureHydrated("c3");
  loader.ensureHydrated("c4");
  assert.equal(loader.isHydrated("c1"), true);
  assert.equal(loader.isHydrated("c2"), true);
  assert.equal(loader.isHydrated("c3"), true);
  assert.equal(loader.isHydrated("c4"), true);

  // Touch c3 so c4 becomes oldest inactive, then async hydrate c5 (deduped concurrent calls)
  loader.ensureHydrated("c3"); // cache hit
  const [p1, p2] = await Promise.all([
    loader.ensureHydratedAsync("c5"),
    loader.ensureHydratedAsync("c5"),
  ]);
  assert.equal(p1, p2);
  assert.equal(loader.isHydrated("c5"), true);
  assert.equal(loader.isHydrated("c3"), true);
  assert.equal(loader.isHydrated("c4"), false, "LRU inactive c4 should be evicted to stub");
  assert.equal(loader.get("c4")._lazyStub, true);
  assert.equal(loader.isHydrated("c1"), true, "pinned chat must never be evicted");
  assert.equal(loader.isHydrated("c2"), true, "busy chat must never be evicted");
  assert.ok(evictedEvents.some((e) => e.chatId === "c4" && e.stub === true));

  // Explicit protectedIds prevents eviction of c3 when c6 is hydrated
  loader.ensureHydrated("c6", { protectedIds: ["c3"] });
  assert.equal(loader.isHydrated("c3"), true, "explicitly protected chat must stay hot");
  assert.equal(loader.isHydrated("c5"), false, "unprotected c5 should be evicted instead");

  const stats = loader.getStats();
  assert.equal(stats.cacheHits >= 1, true);
  assert.equal(stats.hydrateAsyncCount, 1);
  assert.equal(stats.evictions >= 2, true);
  assert.equal(stats.hotCount, 4); // pinned c1 + busy c2 + protected c3 + recent c6
  assert.equal(stats.coldCount, 2); // c4 + c5

  // Race guard: remove() while async read is in flight must not resurrect entry
  const origReadAsync = store.readChatFileAsync.bind(store);
  let releaseRead;
  store.readChatFileAsync = async (chatId) => {
    const res = await origReadAsync(chatId);
    await new Promise((r) => { releaseRead = r; });
    return res;
  };
  const racingPromise = loader.ensureHydratedAsync("c4");
  loader.remove("c4");
  await new Promise((r) => setTimeout(r, 10));
  releaseRead?.();
  await racingPromise;
  assert.equal(loader.get("c4"), null, "removed chat must not resurrect after racing async read");
});

test("projectChatTailWindow, getMessageWorkLog, and estimateChatBytesFast handle pagination, workLog stripping, and O(1) sizing", () => {
  const longTarget = "src/very/deep/module/path/".repeat(8) + "service.mjs";
  const chat = {
    id: "chat_proj",
    title: "Long Conversation",
    members: [{ id: "m1" }, { id: "m2" }],
    resources: [{ id: "r1" }],
    timeline: Array.from({ length: 120 }, (_, i) => ({
      id: `m_${i}`,
      ts: 1000 + i,
      text: `msg body ${i} ${"x".repeat(40)}`,
      ...(i === 119 ? { streaming: true } : {}),
      workLog:
        i === 115 || i === 119
          ? [
              { kind: "tool", toolName: "read_file", verb: "Read", target: longTarget, fullOutput: "SECRET_HUGE_OUT_".repeat(500) },
              { kind: "tool", toolName: "edit_file", verb: "Edited", target: "src/app.mjs", outputPreview: "updated 2 lines" },
            ]
          : [],
    })),
  };

  // 1. Tail window default=50 (sliced 70..120), strips persisted m_115 workLog while keeping streaming m_119
  const tail = projectChatTailWindow(chat);
  assert.deepEqual(tail.timelineMeta, {
    totalCount: 120,
    returnedCount: 50,
    startIndex: 70,
    endIndex: 120,
    hasMoreBefore: true,
    nextBeforeId: "m_70",
    workLogStripped: true,
  });
  const m115 = tail.timeline.find((m) => m.id === "m_115");
  assert.equal("workLog" in m115, false);
  assert.equal(m115.hasWorkLog, true);
  assert.equal(m115.workLogCount, 2);
  assert.ok(m115.workLogPreview.length > 0 && m115.workLogPreview.length <= WORK_LOG_PREVIEW_MAX_CHARS);
  // Source object untouched
  assert.equal(chat.timeline[115].workLog.length, 2);
  // Streaming message retains workLog but blanks fullOutput
  const m119 = tail.timeline.find((m) => m.id === "m_119");
  assert.equal(m119.workLog.length, 2);
  assert.equal(m119.workLog[0].fullOutput, "");

  // 2. Cursor pagination via beforeId and beforeIndex
  const page2 = projectChatTailWindow(chat, { tailLimit: 30, beforeId: tail.timelineMeta.nextBeforeId });
  assert.equal(page2.timelineMeta.startIndex, 40);
  assert.equal(page2.timelineMeta.endIndex, 70);
  assert.equal(page2.timelineMeta.hasMoreBefore, true);
  assert.equal(page2.timelineMeta.nextBeforeId, "m_40");

  const pageStart = projectChatTailWindow(chat, { tailLimit: 10, beforeIndex: 5 });
  assert.equal(pageStart.timelineMeta.startIndex, 0);
  assert.equal(pageStart.timelineMeta.endIndex, 5);
  assert.equal(pageStart.timelineMeta.hasMoreBefore, false);
  assert.equal(pageStart.timelineMeta.nextBeforeId, "");

  // 3. On-demand getMessageWorkLog returns full entries with fullOutput blanked
  const wlRes = getMessageWorkLog(chat, "m_115");
  assert.equal(wlRes.ok, true);
  assert.equal(wlRes.workLogCount, 2);
  assert.equal(wlRes.workLog[0].fullOutput, "");
  assert.equal(wlRes.workLog[1].outputPreview, "updated 2 lines");
  assert.equal(getMessageWorkLog(chat, "missing"), null);

  // 3b. Pure-thinking historical workLog is stripped with hasWorkLog=false / workLogCount=0 / no preview;
  // mixed thinking+tool excludes thinking from count and workLogPreview
  const thinkChat = {
    id: "chat_think_proj",
    timeline: [
      {
        id: "m_pure_think",
        ts: 1,
        text: "done",
        workLog: [{ kind: "thinking", state: "done", text: "SECRET_THOUGHT_ONLY" }],
      },
      {
        id: "m_mixed",
        ts: 2,
        text: "done",
        workLog: [
          { kind: "thinking", state: "done", text: "SECRET_MIXED_THOUGHT" },
          { kind: "tool", toolName: "read_file", verb: "Read", target: "src/a.mjs" },
          { kind: "tool", toolName: "edit_file", verb: "Edited", target: "src/b.mjs" },
        ],
      },
    ],
  };
  const thinkTail = projectChatTailWindow(thinkChat, { includeWorkLog: false });
  const mPure = thinkTail.timeline.find((m) => m.id === "m_pure_think");
  assert.equal("workLog" in mPure, false);
  assert.equal(mPure.hasWorkLog, false);
  assert.equal(mPure.workLogCount, 0);
  assert.equal("workLogPreview" in mPure, false);
  const mMixed = thinkTail.timeline.find((m) => m.id === "m_mixed");
  assert.equal("workLog" in mMixed, false);
  assert.equal(mMixed.hasWorkLog, true);
  assert.equal(mMixed.workLogCount, 2);
  assert.ok(!mMixed.workLogPreview.includes("SECRET_MIXED_THOUGHT"));
  assert.match(mMixed.workLogPreview, /Read src\/a\.mjs/);
  assert.match(mMixed.workLogPreview, /Edited src\/b\.mjs/);
  assert.equal(buildWorkLogPreview([{ kind: "thinking", text: "hidden" }]), "");
  // getMessageWorkLog also filters thinking while leaving raw chat.timeline intact
  const pureWl = getMessageWorkLog(thinkChat, "m_pure_think");
  assert.equal(pureWl.workLogCount, 0);
  assert.deepEqual(pureWl.workLog, []);
  const mixedWl = getMessageWorkLog(thinkChat, "m_mixed");
  assert.equal(mixedWl.workLogCount, 2);
  assert.ok(mixedWl.workLog.every((e) => e.kind !== "thinking"));
  assert.equal(thinkChat.timeline[0].workLog.length, 1, "raw persisted timeline untouched");
  assert.equal(thinkChat.timeline[1].workLog.length, 3, "raw persisted timeline untouched");

  // 4. estimateChatBytesFast must NEVER call JSON.stringify
  const origStringify = JSON.stringify;
  JSON.stringify = () => { throw new Error("JSON.stringify forbidden in estimateChatBytesFast"); };
  try {
    const est = estimateChatBytesFast(chat);
    assert.ok(est > 5_000, `expected substantial byte estimate, got ${est}`);
  } finally {
    JSON.stringify = origStringify;
  }
});

test("UsageLedger uses O(1) append without full rewrite, supports asyncAppend/flush/flushSync, and recovers cleanly", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.parse("2026-12-25T10:00:00.000Z");
  const ledger = createUsageLedger({ dataDir: dir, nowFn: () => now });
  const filePath = ledger.getFilePath();

  ledger.recordTurnUsage({ eventKey: "u1", ts: now - 1000, chatId: "c1", model: "gpt-5", inputTokens: 100, outputTokens: 20 });
  const inodeBefore = fs.statSync(filePath).ino;
  const origRename = fs.renameSync;
  let renameCount = 0;
  fs.renameSync = (...args) => { renameCount++; return origRename(...args); };
  try {
    for (let i = 2; i <= 15; i++) {
      ledger.recordTurnUsage({ eventKey: `u${i}`, ts: now - 1000 + i, chatId: "c1", model: "gpt-5", inputTokens: 10 * i, outputTokens: i });
    }
  } finally {
    fs.renameSync = origRename;
  }
  assert.equal(renameCount, 0, "normal recordTurnUsage appends must not rewrite via temp+rename");
  assert.equal(fs.statSync(filePath).ino, inodeBefore, "inode must remain unchanged across O(1) appends");
  assert.equal(ledger.count(), 15);

  // Async append mode + flush + flushSync + restart recovery
  const asyncLedger = createUsageLedger({ dataDir: dir, nowFn: () => now, asyncAppend: true });
  asyncLedger.recordTurnUsage({ eventKey: "a1", ts: now, chatId: "c2", model: "gpt-5", inputTokens: 50 });
  asyncLedger.recordTurnUsage({ eventKey: "a2", ts: now + 1, chatId: "c2", model: "gpt-5", inputTokens: 60 });
  await asyncLedger.flush();
  asyncLedger.recordTurnUsage({ eventKey: "a3", ts: now + 2, chatId: "c2", model: "gpt-5", inputTokens: 70 }, { flush: false });
  asyncLedger.flushSync();

  const reloaded = createUsageLedger({ dataDir: dir, nowFn: () => now });
  assert.equal(reloaded.count(), 18);

  // Prune drops expired entries atomically and keeps newer entries
  const dropped = reloaded.prune(now + 32 * 86_400_000);
  assert.equal(dropped, 18);
  assert.equal(fs.readFileSync(filePath, "utf8"), "");
});

test("checkpoint-fast-index seeds temp index from real .git/index and CheckpointManager caches index reads", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { repoDir, git } = initGitRepo(dir);
  fs.writeFileSync(path.join(repoDir, "file-0.txt"), "staged-change\n", "utf8");
  git("add", "file-0.txt");
  fs.writeFileSync(path.join(repoDir, "untracked.txt"), "hello\n", "utf8");

  const detailed = await writeWorkingTreeObjectDetailed(repoDir);
  assert.equal(detailed.seeded, true);
  assert.match(detailed.treeHash, /^[0-9a-f]{40}$/);
  assert.ok(detailed.sourceIndexPath.endsWith(path.join(".git", "index")));
  assert.equal(git("diff", "--cached", "--name-only"), "file-0.txt", "real .git/index must stay untouched");

  // Corrupt seed retry safeguard
  const tmpBad = path.join(dir, "tmp-idx");
  const seedInfo = await seedTempIndex(repoDir, tmpBad);
  assert.equal(seedInfo.seeded, true);
  assert.equal(fs.existsSync(tmpBad), true);
  fs.unlinkSync(tmpBad);

  let first = true;
  const retried = await writeWorkingTreeObjectDetailed(repoDir, {
    runGitFn: async (args, opts) => {
      if (first && args.includes("add")) {
        first = false;
        throw new Error("simulated torn index copy");
      }
      const { runGit } = await import("../src/transport/checkpoint-fast-index.mjs");
      return runGit(args, opts);
    },
  });
  assert.equal(retried.retriedEmpty, true);
  assert.equal(retried.treeHash, detailed.treeHash);

  // CheckpointManager per-chatId index cache avoids repeated readFileSync + JSON.parse
  const mgr = new CheckpointManager({ stateDir: path.join(dir, "state") });
  const cp = await mgr.captureSnapshot({ chatId: "chat_cp_cache", cwd: repoDir, summary: "snap 1" });
  assert.equal(mgr.listCheckpoints("chat_cp_cache").length, 1);

  const origRead = fs.readFileSync;
  let indexReads = 0;
  fs.readFileSync = function patched(filePath, ...rest) {
    if (String(filePath).includes(path.join("checkpoints", "chat_cp_cache", "index.json"))) indexReads++;
    return origRead.call(this, filePath, ...rest);
  };
  try {
    assert.equal(mgr.listCheckpoints("chat_cp_cache").length, 1);
    assert.equal(mgr.getCheckpoint("chat_cp_cache", cp.id)?.id, cp.id);
    assert.equal(indexReads, 0, "cached listCheckpoints/getCheckpoint must not re-read index.json");
  } finally {
    fs.readFileSync = origRead;
  }

  assert.equal(mgr.pruneChat("chat_cp_cache"), true);
  assert.equal(mgr.listCheckpoints("chat_cp_cache").length, 0);
});

test("memory-hygiene backup cache serves hits with zero readFileSync and invalidates on create/rollback/delete", (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  invalidateMemoryBackupCache();

  const store = new MemoryStore({ rootDir: dir, storageDir: "state/memories" });
  store.createMemory({ kind: "workflow", scope: "global", title: "Backup Cache Test", content: "step 1\nstep 2", confidence: 0.9 });
  const applied = applyMemoryHygieneProposals(store, []);
  assert.ok(applied.backupId);

  const firstList = listMemoryBackups(store);
  assert.equal(firstList.length, 1);
  assert.equal(getLatestActiveBackup(store)?.backupId, applied.backupId);

  const origRead = fs.readFileSync;
  let backupReads = 0;
  fs.readFileSync = function patched(filePath, ...rest) {
    if (String(filePath).includes("hygiene_")) backupReads++;
    return origRead.call(this, filePath, ...rest);
  };
  try {
    assert.equal(listMemoryBackups(store).length, 1);
    assert.equal(getLatestActiveBackup(store)?.backupId, applied.backupId);
    assert.equal(backupReads, 0, "warm backup cache must perform zero backup file reads");
  } finally {
    fs.readFileSync = origRead;
  }

  // Rollback invalidates cache immediately
  rollbackMemoryBackup(store, applied.backupId);
  assert.equal(getLatestActiveBackup(store), null);
  assert.equal(listMemoryBackups(store)[0].rolledBackAt > 0, true);

  // External delete invalidates cleanly
  fs.unlinkSync(applied.backupPath);
  assert.equal(listMemoryBackups(store).length, 0);
});

test("conversation-search short-circuits empty query, hits _sourceRef WeakMap, and incrementally updates single-chat postings", () => {
  // 1. Empty query must NOT trigger full timeline body reads/corpus build
  let getterHits = 0;
  const lazyMsgs = Array.from({ length: 80 }, (_, i) => {
    const msg = { id: `lm_${i}`, ts: 1000 + i, sender: { label: "Dev" } };
    Object.defineProperty(msg, "text", {
      enumerable: true,
      get() {
        if (i < 79) getterHits++;
        return `message body ${i}`;
      },
    });
    return msg;
  });
  const recentRes = searchConversations({
    collabChats: [{ id: "chat_recent_lazy", title: "Recent Fast", status: "active", updatedAt: 5000, members: [], timeline: lazyMsgs }],
    query: "   ",
  });
  assert.equal(recentRes.mode, "recent");
  assert.equal(recentRes.results.length, 1);
  assert.equal(getterHits, 0, "mode==='recent' must short-circuit before scanning timeline bodies or building corpus");

  // 2. 90 chats with _sourceRef wrappers + single-chat mutation incremental postings reuse
  const baseChats = Array.from({ length: 90 }, (_, i) =>
    makeChat(`sc_${i}`, { updatedAt: 10_000 + i, title: `Search Chat ${i}`, msgCount: 20 }),
  );
  const wrap = () => baseChats.map((c) => ({ ...c, _sourceRef: c }));

  // Warm corpus cache via wrapper objects
  assert.equal(searchConversations({ collabChats: wrap(), query: "unique_before_token" }).total, 0);

  // Mutate a single chat out of 90 (remove old token / add new token)
  baseChats[42].timeline[10].text = "unique_before_token alpha_marker";
  baseChats[42].timeline.push({ id: "sc_42_extra", ts: 99_999, kind: "member", sender: { label: "Dev" }, text: "omega_delta_token" });
  baseChats[42].updatedAt = 99_999;

  const hitNew = searchConversations({ collabChats: wrap(), query: "omega_delta_token" });
  assert.equal(hitNew.total, 1);
  assert.equal(hitNew.results[0].id, "sc_42");

  // Now replace that message text and verify stale postings are removed
  baseChats[42].timeline[20] = { id: "sc_42_extra", ts: 100_000, kind: "member", sender: { label: "Dev" }, text: "replaced_final_token" };
  baseChats[42].updatedAt = 100_000;
  assert.equal(searchConversations({ collabChats: wrap(), query: "omega_delta_token" }).total, 0);
  assert.equal(searchConversations({ collabChats: wrap(), query: "replaced_final_token" }).total, 1);
});

test("DeliveryJournal writes compact JSON and supports debounced async atomic persistence with flushSync protection", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const journal = new DeliveryJournal({ dataDir: dir, asyncPersist: true, debounceMs: 40 });
  for (let i = 1; i <= 5; i++) {
    journal.beginAttempt({ requestId: `dj_${i}`, chatId: "c1", payload: { n: i } });
  }
  journal.markDelivered("dj_1", { turnId: "t1", channel: "collab" });

  // Not yet flushed by debounce timer
  assert.equal(fs.existsSync(journal.filePath), false);

  await journal.flush();
  assert.equal(fs.existsSync(journal.filePath), true);
  const raw = fs.readFileSync(journal.filePath, "utf8");
  assert.equal(raw.trim().includes("\n"), false, "journal file must be compact single-line JSON");

  // Immediate flushSync persists even before debounce timer fires
  journal.beginAttempt({ requestId: "dj_sync", chatId: "c1", payload: { n: 99 } });
  journal.flushSync();

  const reloaded = new DeliveryJournal({ dataDir: dir });
  assert.equal(reloaded.getReceipt("dj_1")?.state, "delivered");
  assert.equal(reloaded.getReceipt("dj_sync")?.state, "uncertain");
});
