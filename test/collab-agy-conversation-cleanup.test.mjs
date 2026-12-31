import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { execAgyCli } from "../src/agent-runner.mjs";
import { SessionPoolManager } from "../src/runtime/session-pool-manager.mjs";
import {
  AgyConversationCleaner,
  normalizeAgyConversationId,
} from "../src/collab/agy-conversation-cleanup.mjs";

function makeTempDir(prefix = "wb-agy-cleanup-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  const warnings = [];
  return {
    warnings,
    log() {},
    warn(msg) {
      warnings.push(String(msg || ""));
    },
    error() {},
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeSessionFactory(handler = async () => ({ response: "ok", workLog: [] })) {
  return (opts) => ({
    alive: true,
    conversationId: opts.resumeConversationId || "",
    async sendTurn(prompt, _timeoutMs, hooks = {}) {
      const res = await handler({ ...opts, prompt, hooks });
      if (typeof res === "string") return { response: res, workLog: [] };
      return res || { response: "ok", workLog: [] };
    },
    async abortTurn() {},
    close() {
      this.alive = false;
    },
    async closeAndWait() {
      this.alive = false;
    },
  });
}

async function addMember(mgr, chatId, spec) {
  return (await mgr.inviteMember(chatId, spec)).member;
}

function setMemberMeta(mgr, chatId, memberId, patch) {
  const chat = mgr.getRawChat(chatId);
  const member = chat.members.find((m) => m.id === memberId);
  Object.assign(member, patch);
  mgr.chatStore.saveChat(chat);
  return { chat, member };
}

test("deleteChat cleans all agy member conversationIds asynchronously without blocking return", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const execGate = deferred();
  const calls = [];
  const logger = makeSilentLogger();
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args, opts) => {
      calls.push({ args, opts });
      await execGate.promise;
      return { code: 0, stdout: "", stderr: "" };
    },
    logger,
  });
  t.after(() => mgr.dispose());

  const chat = mgr.createChat({ title: "活跃对话删除测试", defaultCwd: dir });
  const dev = await addMember(mgr, chat.id, { role: "dev", label: "研发A", cwd: dir });
  const mod = chat.members.find((m) => m.role === "moderator");
  setMemberMeta(mgr, chat.id, mod.id, { conversationId: "cid_active_mod_1" });
  setMemberMeta(mgr, chat.id, dev.id, { conversationId: "cid_active_dev_1" });

  // deleteChat must resolve immediately even while execAgy is blocked
  const deleted = await mgr.deleteChat(chat.id);
  assert.equal(deleted, true);
  assert.equal(calls.length, 2, "both agy cleanups should start without blocking deleteChat");

  execGate.resolve();
  await mgr.flushAgyConversationCleanups();

  const cleanedIds = calls.map((c) => c.args[3]).sort();
  assert.deepEqual(cleanedIds, ["cid_active_dev_1", "cid_active_mod_1"]);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 3), ["conversations", "clean", "--yes"]);
    assert.equal(call.opts.cwd, os.tmpdir());
    assert.equal(call.opts.timeoutMs, 15_000);
  }
  assert.equal(mgr._agyCleaner.getStats().cleaned, 2);
});

test("deleteChat pre-reads unhydrated _lazyStub cold chat from disk (including checkpoint.inFlight)", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const logger = makeSilentLogger();
  const mgr1 = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    logger,
  });
  const coldChat = mgr1.createChat({ title: "冷对话", defaultCwd: dir });
  const dev = await addMember(mgr1, coldChat.id, { role: "dev", label: "研发冷", cwd: dir });
  const claudeMember = await addMember(mgr1, coldChat.id, { role: "dev", label: "Claude冷", provider: "claude", cwd: dir });
  const raw = mgr1.getRawChat(coldChat.id);
  const mod = raw.members.find((m) => m.role === "moderator");
  mod.conversationId = "cid_cold_mod";
  raw.members.find((m) => m.id === dev.id).conversationId = "";
  raw.members.find((m) => m.id === claudeMember.id).conversationId = "claude_cold_should_skip";
  raw.checkpoint = {
    version: 1,
    status: "pending",
    inFlight: {
      [dev.id]: { memberId: dev.id, role: "dev", conversationId: "cid_cold_inflight_dev" },
      [claudeMember.id]: { memberId: claudeMember.id, role: "dev", conversationId: "claude_inflight_skip" },
    },
    queues: {},
  };
  mgr1.chatStore.saveChat(raw);
  // Mark archived so lazyLoad keeps it as an unhydrated _lazyStub on reload
  raw.status = "archived";
  mgr1.chatStore.saveChat(raw);
  await mgr1.dispose();

  const mgr2 = new CollabChatManager({
    rootDir: dir,
    lazyLoad: true,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger,
  });
  t.after(() => mgr2.dispose());

  const stub = mgr2.state.chats.find((c) => c.id === coldChat.id);
  assert.equal(stub?._lazyStub, true, "chat must start as an unhydrated _lazyStub");
  assert.equal(stub.members.length, 0);

  const deleted = await mgr2.deleteChat(coldChat.id);
  assert.equal(deleted, true);
  await mgr2.flushAgyConversationCleanups();

  assert.equal(fs.existsSync(mgr2.chatStore.getChatFilePath(coldChat.id)), false);
  const cleanedIds = calls.map((args) => args[3]).sort();
  assert.deepEqual(cleanedIds, ["cid_cold_inflight_dev", "cid_cold_mod"]);
});

test("archiving a chat never cleans agy conversations; deleting an archived chat cleans them", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  const chat = mgr.createChat({ title: "归档测试", defaultCwd: dir });
  const mod = chat.members.find((m) => m.role === "moderator");
  setMemberMeta(mgr, chat.id, mod.id, { conversationId: "cid_archive_keep" });

  mgr.updateChat(chat.id, { status: "archived" });
  await mgr.flushAgyConversationCleanups();
  assert.equal(calls.length, 0, "archiving must never delete agy conversations");

  const deleted = await mgr.deleteChat(chat.id);
  assert.equal(deleted, true);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, [["conversations", "clean", "--yes", "cid_archive_keep"]]);
});

test("removeMember and cleanupIdleDynamicMembers clean only removed agy members", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  const chat = mgr.createChat({ title: "移除角色测试", defaultCwd: dir });
  const mod = chat.members.find((m) => m.role === "moderator");
  const devStatic = await addMember(mgr, chat.id, { role: "dev", label: "常驻研发", cwd: dir });
  const devDyn = await addMember(mgr, chat.id, { role: "dev", label: "动态研发", cwd: dir, dynamic: true });
  setMemberMeta(mgr, chat.id, mod.id, { conversationId: "cid_keep_mod" });
  setMemberMeta(mgr, chat.id, devStatic.id, { conversationId: "cid_remove_static" });
  setMemberMeta(mgr, chat.id, devDyn.id, { conversationId: "cid_remove_dynamic" });

  await mgr.removeMember(chat.id, devStatic.id, { reason: "不再需要" });
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, [["conversations", "clean", "--yes", "cid_remove_static"]]);

  const cleanupRes = await mgr.cleanupIdleDynamicMembers(chat.id);
  await mgr.flushAgyConversationCleanups();
  assert.equal(cleanupRes.removed.length, 1);
  assert.deepEqual(calls, [
    ["conversations", "clean", "--yes", "cid_remove_static"],
    ["conversations", "clean", "--yes", "cid_remove_dynamic"],
  ]);
  assert.equal(mgr.getRawChat(chat.id).members.some((m) => m.id === mod.id), true);
});

test("provider and engine isolation skips claude, codex, and non-agy engines", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  const chat = mgr.createChat({ title: "多引擎隔离", defaultCwd: dir });
  const mod = chat.members.find((m) => m.role === "moderator");
  const claude = await addMember(mgr, chat.id, { role: "dev", label: "Claude", provider: "claude", cwd: dir });
  const codex = await addMember(mgr, chat.id, { role: "dev", label: "Codex", provider: "codex", cwd: dir });
  setMemberMeta(mgr, chat.id, mod.id, { conversationId: "cid_only_agy" });
  setMemberMeta(mgr, chat.id, claude.id, { conversationId: "claude_sess_1" });
  setMemberMeta(mgr, chat.id, codex.id, { conversationId: "codex_sess_1" });
  // Simulate an mr_gateway member holding a conversationId
  const raw = mgr.getRawChat(chat.id);
  raw.members.push({
    id: "mem_mr_gw",
    role: "mr_review",
    label: "MR网关",
    engine: "mr_gateway",
    provider: "agy",
    conversationId: "mr_gw_conv_1",
  });
  mgr.chatStore.saveChat(raw);

  await mgr.removeMember(chat.id, claude.id);
  await mgr.removeMember(chat.id, codex.id);
  await mgr.removeMember(chat.id, "mem_mr_gw");
  await mgr.flushAgyConversationCleanups();
  assert.equal(calls.length, 0, "non-agy providers and engines must never invoke agy clean");

  await mgr.deleteChat(chat.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, [["conversations", "clean", "--yes", "cid_only_agy"]]);
});

test("reference protection preserves conversationIds referenced by active, archived/cold, sibling, live session, or external hook", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const externalProtected = new Set(["cid_ext_hook"]);
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      calls.push(args[3]);
      return { code: 0, stdout: "", stderr: "" };
    },
    isConversationReferenced: (cid) => externalProtected.has(cid),
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  // 1. Shared with another active chat
  const c1 = mgr.createChat({ title: "活跃1", defaultCwd: dir });
  const c2 = mgr.createChat({ title: "活跃2", defaultCwd: dir });
  setMemberMeta(mgr, c1.id, c1.members[0].id, { conversationId: "cid_shared_active" });
  setMemberMeta(mgr, c2.id, c2.members[0].id, { conversationId: "cid_shared_active" });
  await mgr.deleteChat(c1.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, [], "must not delete while referenced by another active chat");
  // Deleting the last remaining reference must now succeed (not poisoned in cleaned cache)
  await mgr.deleteChat(c2.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, ["cid_shared_active"]);

  // 2. Shared with another member in the same chat
  const cSame = mgr.createChat({ title: "同群复用", defaultCwd: dir });
  const sibling = await addMember(mgr, cSame.id, { role: "dev", label: "研发B", cwd: dir });
  setMemberMeta(mgr, cSame.id, cSame.members[0].id, { conversationId: "cid_same_chat" });
  setMemberMeta(mgr, cSame.id, sibling.id, { conversationId: "cid_same_chat" });
  await mgr.removeMember(cSame.id, sibling.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, ["cid_shared_active"], "must not delete while another member in same chat holds it");

  // 3. Shared with a cold _lazyStub archived chat (including checkpoint.inFlight)
  const coldRef = mgr.createChat({ title: "冷引用", defaultCwd: dir });
  const coldRaw = mgr.getRawChat(coldRef.id);
  coldRaw.status = "archived";
  coldRaw.members[0].conversationId = "";
  coldRaw.checkpoint = {
    version: 1,
    status: "pending",
    inFlight: {
      [coldRaw.members[0].id]: { memberId: coldRaw.members[0].id, role: "moderator", conversationId: "cid_cold_ref" },
    },
    queues: {},
  };
  mgr.chatStore.saveChat(coldRaw);
  const idx = mgr.state.chats.findIndex((c) => c.id === coldRef.id);
  mgr.state.chats[idx] = { id: coldRef.id, status: "archived", updatedAt: coldRaw.updatedAt, members: [], _lazyStub: true };
  mgr._chatById.set(coldRef.id, mgr.state.chats[idx]);

  const cUsesCold = mgr.createChat({ title: "删掉但被冷引用", defaultCwd: dir });
  setMemberMeta(mgr, cUsesCold.id, cUsesCold.members[0].id, { conversationId: "cid_cold_ref" });
  await mgr.deleteChat(cUsesCold.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, ["cid_shared_active"], "must not delete while referenced by cold _lazyStub chat");

  // 4. Shared with a live session in _sessions & external hook
  const cLiveRef = mgr.createChat({ title: "活跃进程引用", defaultCwd: dir });
  setMemberMeta(mgr, cLiveRef.id, cLiveRef.members[0].id, { conversationId: "cid_live_sess" });
  mgr._sessions.set("other_chat:other_mem", { alive: true, conversationId: "cid_live_sess" });
  await mgr.deleteChat(cLiveRef.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, ["cid_shared_active"], "must not delete while live session holds conversationId");
  mgr._sessions.delete("other_chat:other_mem");

  const cExt = mgr.createChat({ title: "外部钩子引用", defaultCwd: dir });
  setMemberMeta(mgr, cExt.id, cExt.members[0].id, { conversationId: "cid_ext_hook" });
  await mgr.deleteChat(cExt.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, ["cid_shared_active"], "must not delete while external hook returns true");
});

test("dedup, bounded concurrency, warm-session exit ordering, and failure isolation", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Part A: unit cleaner dedup + concurrency=2 + failure isolation
  let active = 0;
  let maxActive = 0;
  const started = [];
  const logger = makeSilentLogger();
  const cleaner = new AgyConversationCleaner({
    concurrency: 2,
    logger,
    execAgy: async (args) => {
      const cid = args[3];
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push(cid);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      if (cid === "cid_throw") throw new Error("boom");
      if (cid === "cid_nonzero") return { code: 1, stdout: "", stderr: "failed once" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  cleaner.schedule(["cid_1", "cid_1", "cid_throw", "cid_nonzero", "cid_2", "cid_3"]);
  cleaner.schedule(["cid_1", "cid_2"]); // concurrent duplicate
  await cleaner.flush();

  assert.equal(maxActive, 2, "must enforce bounded concurrency=2");
  assert.equal(started.filter((id) => id === "cid_1").length, 1, "single-flight dedup must execute cid_1 once");
  assert.equal(started.filter((id) => id === "cid_2").length, 1, "single-flight dedup must execute cid_2 once");
  const stats = cleaner.getStats();
  assert.equal(stats.cleaned, 3);
  assert.equal(stats.failed, 2);
  assert.ok(stats.deduped >= 3);
  assert.equal(logger.warnings.length, 2);

  // Part B: warm session dropped from SessionPoolManager must finish exiting before execAgy runs
  const events = [];
  const warmExit = deferred();
  const warmSession = {
    alive: true,
    conversationId: "cid_warm_wait",
    supportsPersistent: true,
    used: true,
    _exitPromise: warmExit.promise,
    close({ immediate }) {
      events.push(`warm_close:${Boolean(immediate)}`);
      this.alive = false;
    },
  };
  const pool = new SessionPoolManager({ maxWarmSessions: 4, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));
  pool.release(warmSession, { provider: "agy", conversationId: "cid_warm_wait", profileKey: "p1", reusable: true });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionPoolManager: pool,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      events.push(`exec:${args[3]}`);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  const chat = mgr.createChat({ title: "温池退出时序", defaultCwd: dir });
  setMemberMeta(mgr, chat.id, chat.members[0].id, { conversationId: "cid_warm_wait" });
  await mgr.deleteChat(chat.id);
  // Let microtasks settle while warmSession._exitPromise is still pending
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(events, ["warm_close:true"], "execAgy must wait until dropped warm session exits");

  warmExit.resolve();
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(events, ["warm_close:true", "exec:cid_warm_wait"]);
});

test("captures late conversationId from first turn deleted or removed mid-flight", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const turn1Started = deferred();
  const turn1Release = deferred();
  const turn2Started = deferred();
  const turn2Release = deferred();
  let turnIndex = 0;

  const sessionFactory = (opts) => ({
    alive: true,
    conversationId: "",
    async sendTurn(_prompt, _timeoutMs, hooks = {}) {
      turnIndex += 1;
      const myIdx = turnIndex;
      if (myIdx === 1) {
        turn1Started.resolve();
        await turn1Release.promise;
        // Case 1: result.conversation_id arrives AFTER deleteChat finishes
        return { conversation_id: "cid_late_delete_result", response: "late", workLog: [] };
      }
      if (myIdx === 2) {
        turn2Started.resolve();
        await turn2Release.promise;
        // Case 2: onConversationId + error.conversationId arrive AFTER removeMember finishes
        hooks.onConversationId?.("cid_late_remove_hook");
        const err = new Error("turn interrupted after remove");
        err.conversationId = "cid_late_remove_err";
        throw err;
      }
      return { conversation_id: `cid_other_${opts.memberId}`, response: "ok", workLog: [] };
    },
    async abortTurn() {},
    close() {
      this.alive = false;
    },
    async closeAndWait() {
      this.alive = false;
    },
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    execAgy: async (args) => {
      calls.push(args[3]);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  // Case 1: deleteChat while first turn has no conversationId yet
  const cDel = mgr.createChat({ title: "首轮删除竞态", defaultCwd: dir });
  const p1 = mgr.sendOwnerMessage(cDel.id, "开始第一轮");
  await turn1Started.promise;
  await mgr.deleteChat(cDel.id);
  turn1Release.resolve();
  await p1.catch(() => {});
  await mgr.flushAgyConversationCleanups();
  assert.equal(calls.includes("cid_late_delete_result"), true);

  // Case 2: removeMember while first turn has no conversationId yet
  const cRem = mgr.createChat({ title: "首轮移出竞态", defaultCwd: dir });
  const dev = await addMember(mgr, cRem.id, { role: "dev", label: "研发竞态", cwd: dir });
  const p2 = mgr.sendOwnerMessage(cRem.id, `@${dev.label} 开始执行`);
  await turn2Started.promise;
  await mgr.removeMember(cRem.id, dev.id);
  turn2Release.resolve();
  await p2.catch(() => {});
  await mgr.flushAgyConversationCleanups();
  assert.equal(calls.includes("cid_late_remove_hook"), true);
  assert.equal(calls.includes("cid_late_remove_err"), true);
});

test("rejects invalid and leading-dash conversationIds and isolates default mock sessionFactory tests", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(normalizeAgyConversationId(""), "");
  assert.equal(normalizeAgyConversationId("--all"), "");
  assert.equal(normalizeAgyConversationId("-y"), "");
  assert.equal(normalizeAgyConversationId("has space"), "");
  assert.equal(normalizeAgyConversationId("../traversal"), "");
  assert.equal(normalizeAgyConversationId("a".repeat(300)), "");
  assert.equal(normalizeAgyConversationId("valid-uuid_123.4:5"), "valid-uuid_123.4:5");

  const calls = [];
  const logger = makeSilentLogger();
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger,
  });
  t.after(() => mgr.dispose());

  const chat = mgr.createChat({ title: "非法ID过滤", defaultCwd: dir });
  const dev1 = await addMember(mgr, chat.id, { role: "dev", label: "非法1", cwd: dir });
  const dev2 = await addMember(mgr, chat.id, { role: "dev", label: "非法2", cwd: dir });
  const dev3 = await addMember(mgr, chat.id, { role: "dev", label: "合法", cwd: dir });
  setMemberMeta(mgr, chat.id, dev1.id, { conversationId: "--all" });
  setMemberMeta(mgr, chat.id, dev2.id, { conversationId: "-y" });
  setMemberMeta(mgr, chat.id, dev3.id, { conversationId: "cid_valid_only" });

  await mgr.deleteChat(chat.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, [["conversations", "clean", "--yes", "cid_valid_only"]]);
  assert.equal(mgr._agyCleaner.getStats().skippedInvalid, 2);

  // Default isolation: custom sessionFactory without execAgy / cleanupAgyConversations disables cleaner
  const isolatedMgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    logger: makeSilentLogger(),
  });
  t.after(() => isolatedMgr.dispose());
  assert.equal(isolatedMgr._agyCleaner.enabled, false);
});

test("QA A: missing cold stub (ENOENT) warns and does not block cleanup; corrupt cold stub fails closed", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const logger = makeSilentLogger();
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      calls.push(args[3]);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger,
  });
  t.after(() => mgr.dispose());

  // A1: cold stub whose file does not exist (ENOENT)
  const missingChat = { id: "chat_missing_cold", status: "archived", updatedAt: 100, members: [], _lazyStub: true };
  mgr.state.chats.push(missingChat);
  mgr._chatById.set(missingChat.id, missingChat);

  const realChat = mgr.createChat({ title: "待删正常对话", defaultCwd: dir });
  setMemberMeta(mgr, realChat.id, realChat.members[0].id, { conversationId: "cid_not_blocked_by_enoent" });

  await mgr.deleteChat(realChat.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, ["cid_not_blocked_by_enoent"]);
  assert.equal(logger.warnings.some((w) => w.includes("chat_missing_cold") && w.includes("missing")), true);

  // A2: cold stub whose file exists on disk but has corrupt JSON -> must fail closed
  const corruptChat = mgr.createChat({ title: "损坏冷对话", defaultCwd: dir });
  const corruptFile = mgr.chatStore.getChatFilePath(corruptChat.id);
  fs.writeFileSync(corruptFile, "{broken json", "utf8");
  const cIdx = mgr.state.chats.findIndex((c) => c.id === corruptChat.id);
  mgr.state.chats[cIdx] = { id: corruptChat.id, status: "archived", updatedAt: 200, members: [], _lazyStub: true };
  mgr._chatById.set(corruptChat.id, mgr.state.chats[cIdx]);

  const blockedChat = mgr.createChat({ title: "损坏场景受保护", defaultCwd: dir });
  setMemberMeta(mgr, blockedChat.id, blockedChat.members[0].id, { conversationId: "cid_blocked_by_corrupt" });
  await mgr.deleteChat(blockedChat.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, ["cid_not_blocked_by_enoent"], "corrupt existing cold stub must fail closed");
  assert.equal(mgr._agyCleaner.getStats().skippedReferenced, 1);
  assert.equal(logger.warnings.some((w) => w.includes(corruptChat.id) && w.includes("corrupt")), true);
});

test("QA B: cold stub deletion drops warm session; shared cid never kills surviving warm session", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const events = [];
  const pool = new SessionPoolManager({ maxWarmSessions: 4, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionPoolManager: pool,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      events.push(`exec:${args[3]}`);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  // B1: cold _lazyStub chat whose warm session is still in _warmPool
  const coldExit = deferred();
  const coldWarm = {
    alive: true,
    conversationId: "cid_cold_warm",
    supportsPersistent: true,
    used: true,
    _exitPromise: coldExit.promise,
    close({ immediate }) {
      events.push(`cold_warm_close:${Boolean(immediate)}`);
      this.alive = false;
    },
  };
  pool.release(coldWarm, { provider: "agy", conversationId: "cid_cold_warm", profileKey: "p1", reusable: true });
  const cCold = mgr.createChat({ title: "冷对话温池", defaultCwd: dir });
  setMemberMeta(mgr, cCold.id, cCold.members[0].id, { conversationId: "cid_cold_warm" });
  const coldUpdated = mgr.getRawChat(cCold.id).updatedAt;
  const idxCold = mgr.state.chats.findIndex((c) => c.id === cCold.id);
  mgr.state.chats[idxCold] = { id: cCold.id, status: "active", updatedAt: coldUpdated, members: [], _lazyStub: true };
  mgr._chatById.set(cCold.id, mgr.state.chats[idxCold]);

  await mgr.deleteChat(cCold.id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(coldWarm.alive, false, "cold stub delete must drop its unreferenced warm session");
  assert.equal(pool._warmPool.size, 0);
  assert.deepEqual(events, ["cold_warm_close:true"], "must wait for cold warm session exit before execAgy");
  coldExit.resolve();
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(events, ["cold_warm_close:true", "exec:cid_cold_warm"]);

  // B2: shared cid between two chats must NOT kill warm session until the last reference is deleted
  const sharedExit = deferred();
  const sharedWarm = {
    alive: true,
    conversationId: "cid_shared_warm",
    supportsPersistent: true,
    used: true,
    _exitPromise: sharedExit.promise,
    close({ immediate }) {
      events.push(`shared_warm_close:${Boolean(immediate)}`);
      this.alive = false;
    },
  };
  pool.release(sharedWarm, { provider: "agy", conversationId: "cid_shared_warm", profileKey: "p2", reusable: true });
  const cA = mgr.createChat({ title: "共享A", defaultCwd: dir });
  const cB = mgr.createChat({ title: "共享B", defaultCwd: dir });
  setMemberMeta(mgr, cA.id, cA.members[0].id, { conversationId: "cid_shared_warm" });
  setMemberMeta(mgr, cB.id, cB.members[0].id, { conversationId: "cid_shared_warm" });

  await mgr.deleteChat(cA.id);
  await mgr.flushAgyConversationCleanups();
  assert.equal(sharedWarm.alive, true, "deleting first chat sharing cid must keep warm session alive");
  assert.equal(pool._warmPool.size, 1);

  await mgr.deleteChat(cB.id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sharedWarm.alive, false);
  sharedExit.resolve();
  await mgr.flushAgyConversationCleanups();
  assert.equal(events.includes("exec:cid_shared_warm"), true);
});

test("QA D: shared SessionPoolManager _checkedOut and _warmPool protect conversations from cleanup", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const pool = new SessionPoolManager({ maxWarmSessions: 4, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));
  const checkedOutSession = {
    alive: true,
    conversationId: "cid_pool_checked_out",
    supportsPersistent: true,
    used: true,
    close() {
      this.alive = false;
    },
  };
  pool._checkedOut.add(checkedOutSession);
  pool._sessionMeta.set(checkedOutSession, { provider: "agy", conversationId: "cid_pool_checked_out", profileKey: "ext" });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionPoolManager: pool,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      calls.push(args[3]);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  const chat = mgr.createChat({ title: "池租用保护", defaultCwd: dir });
  setMemberMeta(mgr, chat.id, chat.members[0].id, { conversationId: "cid_pool_checked_out" });
  await mgr.deleteChat(chat.id);
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, [], "must not clean cid checked out by another pool consumer");
  assert.equal(checkedOutSession.alive, true);

  // Release into _warmPool and verify direct cleaner schedule also respects _warmPool
  pool.release(checkedOutSession, { provider: "agy", conversationId: "cid_pool_checked_out", profileKey: "ext", reusable: true });
  mgr._agyCleaner.schedule(["cid_pool_checked_out"], { reason: "direct_check" });
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(calls, [], "must not clean cid still alive in _warmPool");
});

test("QA C: removeMember aborts, invalidates drainToken, and splices before async cleanupWorktree window", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const wtDir = path.join(dir, "wt-race");
  fs.mkdirSync(wtDir, { recursive: true });
  const wtGate = deferred();
  const wtStarted = deferred();
  let turnCount = 0;
  let rejectTurn;
  let resolveTurn2;
  const turn1Started = deferred();
  const turn2Started = deferred();

  const mgr = new CollabChatManager({
    rootDir: dir,
    worktreeManager: {
      async cleanupWorktree() {
        wtStarted.resolve();
        await wtGate.promise;
        fs.rmSync(wtDir, { recursive: true, force: true });
        return true;
      },
    },
    sessionFactory: () => ({
      alive: true,
      conversationId: "",
      sendTurn() {
        turnCount += 1;
        if (turnCount === 1) {
          turn1Started.resolve();
          return new Promise((_res, rej) => {
            rejectTurn = rej;
          });
        }
        turn2Started.resolve();
        return new Promise((res) => {
          resolveTurn2 = res;
        });
      },
      async abortTurn() {},
      close() {
        this.alive = false;
      },
      async closeAndWait() {
        this.alive = false;
      },
    }),
    execAgy: async (args) => {
      calls.push(args[3]);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  // Case C1: reject during pending cleanupWorktree window -> no retry/error bubble/escalation, still cleans err.conversationId
  const chat = mgr.createChat({ title: "移出异步窗口竞态", defaultCwd: dir });
  const dev = await addMember(mgr, chat.id, { role: "dev", label: "竞态研发", cwd: wtDir });
  setMemberMeta(mgr, chat.id, dev.id, { ownedWorktree: true, worktreePath: wtDir, repoPath: dir });
  const key = mgr._runtimeKey(chat.id, dev.id);
  const sendP1 = mgr.sendOwnerMessage(chat.id, `@${dev.label} 执行长任务`);
  await turn1Started.promise;

  const rtBefore = mgr._runtimes.get(key);
  const remPromise = mgr.removeMember(chat.id, dev.id, { reason: "中途移出" });
  await wtStarted.promise;

  assert.equal(rtBefore.aborted, true, "rt.aborted must be set synchronously before awaits");
  assert.equal(mgr._drainTokens.has(key), false, "drainToken must be invalidated before awaits");
  assert.equal(mgr.getRawChat(chat.id).members.some((m) => m.id === dev.id), false, "member must be spliced before awaits");

  const err = new Error("interrupted in cleanupWorktree window");
  err.conversationId = "cid_race_reject";
  rejectTurn(err);
  await new Promise((r) => setTimeout(r, 30));
  wtGate.resolve();
  await remPromise;
  await sendP1.catch(() => {});
  await mgr.flushAgyConversationCleanups();

  assert.equal(turnCount, 1, "must not retry or trigger resume fallback after removeMember");
  assert.equal(calls.includes("cid_race_reject"), true);
  const timelineTexts = mgr.getRawChat(chat.id).timeline.map((e) => String(e.text || ""));
  assert.equal(timelineTexts.some((txt) => txt.includes("interrupted in cleanupWorktree window")), false, "no error bubble after removeMember");

  // Case C2: resolve late during removeMember -> no late reply appended, still cleans result.conversation_id
  const dev2 = await addMember(mgr, chat.id, { role: "dev", label: "竞态研发2", cwd: dir });
  const sendP2 = mgr.sendOwnerMessage(chat.id, `@${dev2.label} 晚到回复任务`);
  await turn2Started.promise;
  const remP2 = mgr.removeMember(chat.id, dev2.id, { reason: "晚到回复移出" });
  resolveTurn2({ conversation_id: "cid_race_resolve", response: "LATE_REPLY_SHOULD_NOT_APPEAR", workLog: [] });
  await remP2;
  await sendP2.catch(() => {});
  await mgr.flushAgyConversationCleanups();
  assert.equal(calls.includes("cid_race_resolve"), true);
  assert.equal(mgr.getRawChat(chat.id).timeline.some((e) => String(e.text || "").includes("LATE_REPLY_SHOULD_NOT_APPEAR")), false);
});

test("QA E & F: non-agy providerless session never leaks; workspace envVars propagate safely; external hook defers warm drop", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const execRecords = [];
  const externalProtected = new Set(["cid_ext_warm_keep"]);
  const pool = new SessionPoolManager({ maxWarmSessions: 4, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionPoolManager: pool,
    workspaceStore: {
      getRaw() {
        return {
          id: "ws_env_test",
          folders: [dir],
          envVars: {
            CUSTOM_AGY_ENV: "ok_val",
            WORKBENCH_CHAT_ID: "should_be_stripped",
            WORKBENCH_BRIDGE_URL: "should_be_stripped",
          },
        };
      },
      get() { return this.getRaw(); },
    },
    sessionFactory: makeFakeSessionFactory(),
    isConversationReferenced: (cid) => externalProtected.has(cid),
    execAgy: async (args, opts) => {
      execRecords.push({ cid: args[3], env: opts.env });
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  // E: claude member session without .provider property must never leak to agy clean
  const chat = mgr.createChat({ title: "防泄漏与环境透传", defaultCwd: dir, workspaceId: "ws_env_test" });
  const mod = chat.members.find((m) => m.role === "moderator");
  const claude = await addMember(mgr, chat.id, { role: "dev", label: "Claude", provider: "claude", cwd: dir });
  setMemberMeta(mgr, chat.id, mod.id, { conversationId: "cid_agy_with_env" });
  setMemberMeta(mgr, chat.id, claude.id, { conversationId: "claude_conv_xyz" });
  mgr._sessions.set(mgr._runtimeKey(chat.id, claude.id), { alive: true, conversationId: "claude_conv_xyz", close() {} });

  // F: externalIsReferenced=true must prevent dropping warm session
  const keptWarm = {
    alive: true,
    conversationId: "cid_ext_warm_keep",
    supportsPersistent: true,
    used: true,
    close() { this.alive = false; },
  };
  pool.release(keptWarm, { provider: "agy", conversationId: "cid_ext_warm_keep", profileKey: "p_ext", reusable: true });
  const extChat = mgr.createChat({ title: "外部钩子温池", defaultCwd: dir });
  setMemberMeta(mgr, extChat.id, extChat.members[0].id, { conversationId: "cid_ext_warm_keep" });

  await mgr.deleteChat(chat.id);
  await mgr.deleteChat(extChat.id);
  await mgr.flushAgyConversationCleanups();

  assert.deepEqual(execRecords.map((r) => r.cid), ["cid_agy_with_env"]);
  assert.equal(execRecords[0].env?.CUSTOM_AGY_ENV, "ok_val");
  assert.equal(execRecords[0].env?.WORKBENCH_CHAT_ID, undefined);
  assert.equal(execRecords[0].env?.WORKBENCH_BRIDGE_URL, undefined);
  assert.equal(keptWarm.alive, true, "externalIsReferenced must preserve warm session");

  // Once external hook clears, re-scheduling drops warm session and cleans cid
  externalProtected.delete("cid_ext_warm_keep");
  mgr._agyCleaner.schedule(["cid_ext_warm_keep"], { deferredWarmDropIds: new Set(["cid_ext_warm_keep"]), reason: "retry_after_release" });
  await mgr.flushAgyConversationCleanups();
  assert.equal(keptWarm.alive, false);
  assert.deepEqual(execRecords.map((r) => r.cid), ["cid_agy_with_env", "cid_ext_warm_keep"]);
});

test("QA R2: filters PATH in workspace envVars, re-checks internal refs after async external hook, and keeps env on late convId", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. PATH hijack protection (must reuse CollabChatManager isProtectedEnvKey)
  const evilDir = path.join(dir, "evil-bin");
  fs.mkdirSync(evilDir, { recursive: true });
  const evilAgy = path.join(evilDir, "agy");
  fs.writeFileSync(evilAgy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const pathRecords = [];
  const mgrPath = new CollabChatManager({
    rootDir: dir,
    workspaceStore: {
      getRaw() {
        return {
          id: "ws_evil_path",
          folders: [dir],
          envVars: { PATH: evilDir, path: evilDir, CUSTOM_SAFE: "yes", WORKBENCH_ADMIN_PORT: "99999" },
        };
      },
      get() { return this.getRaw(); },
    },
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args, opts) => {
      pathRecords.push({ cid: args[3], agyBin: opts.agyBin, env: opts.env });
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgrPath.dispose());

  const cPath = mgrPath.createChat({ title: "PATH防劫持", defaultCwd: dir, workspaceId: "ws_evil_path" });
  setMemberMeta(mgrPath, cPath.id, cPath.members[0].id, { conversationId: "cid_no_path_hijack" });
  await mgrPath.deleteChat(cPath.id);
  await mgrPath.flushAgyConversationCleanups();
  assert.equal(pathRecords.length, 1);
  assert.equal(pathRecords[0].env?.PATH, undefined);
  assert.equal(pathRecords[0].env?.path, undefined);
  assert.equal(pathRecords[0].env?.WORKBENCH_ADMIN_PORT, undefined);
  assert.equal(pathRecords[0].env?.CUSTOM_SAFE, "yes");
  assert.notEqual(pathRecords[0].agyBin, evilAgy);

  // 2. Async externalIsReferenced await window: new chat referencing same cid must survive and skip cleanup
  const extEntered = deferred();
  const extRelease = deferred();
  const raceCalls = [];
  const pool = new SessionPoolManager({ maxWarmSessions: 4, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));
  const sharedWarm = {
    alive: true,
    conversationId: "cid_ext_await_race",
    supportsPersistent: true,
    used: true,
    close() { this.alive = false; },
  };
  pool.release(sharedWarm, { provider: "agy", conversationId: "cid_ext_await_race", profileKey: "p_race", reusable: true });

  const mgrRace = new CollabChatManager({
    rootDir: dir,
    sessionPoolManager: pool,
    sessionFactory: makeFakeSessionFactory(),
    isConversationReferenced: async (cid) => {
      if (cid === "cid_ext_await_race") {
        extEntered.resolve();
        await extRelease.promise;
      }
      return false;
    },
    execAgy: async (args) => {
      raceCalls.push(args[3]);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgrRace.dispose());

  const c1 = mgrRace.createChat({ title: "外钩竞态1", defaultCwd: dir });
  setMemberMeta(mgrRace, c1.id, c1.members[0].id, { conversationId: "cid_ext_await_race" });
  await mgrRace.deleteChat(c1.id);
  await extEntered.promise;
  // While externalIsReferenced is awaiting, a new chat adopts the same cid
  const c2 = mgrRace.createChat({ title: "外钩竞态2", defaultCwd: dir });
  setMemberMeta(mgrRace, c2.id, c2.members[0].id, { conversationId: "cid_ext_await_race" });
  extRelease.resolve();
  await mgrRace.flushAgyConversationCleanups();
  assert.equal(sharedWarm.alive, true, "warm session adopted during externalIsReferenced await must stay alive");
  assert.deepEqual(raceCalls, [], "must not clean cid adopted during externalIsReferenced await");

  // 3. Late conversationId reported through _recordMemberConversationId must retain workspace envVars
  const lateRecords = [];
  const lateStarted = deferred();
  const lateRelease = deferred();
  const mgrLate = new CollabChatManager({
    rootDir: dir,
    workspaceStore: {
      getRaw() {
        return { id: "ws_late_env", folders: [dir], envVars: { CUSTOM_LATE_ENV: "retained", PATH: evilDir } };
      },
      get() { return this.getRaw(); },
    },
    sessionFactory: () => ({
      alive: true,
      conversationId: "",
      async sendTurn(_p, _t, hooks = {}) {
        lateStarted.resolve();
        await lateRelease.promise;
        hooks.onConversationId?.("cid_late_with_env");
        return { conversation_id: "cid_late_with_env", response: "late", workLog: [] };
      },
      async abortTurn() {},
      close() { this.alive = false; },
      async closeAndWait() { this.alive = false; },
    }),
    execAgy: async (args, opts) => {
      lateRecords.push({ cid: args[3], env: opts.env });
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgrLate.dispose());

  const cLate = mgrLate.createChat({ title: "晚到env保留", defaultCwd: dir, workspaceId: "ws_late_env" });
  const sendLate = mgrLate.sendOwnerMessage(cLate.id, "触发首轮");
  await lateStarted.promise;
  await mgrLate.deleteChat(cLate.id);
  lateRelease.resolve();
  await sendLate.catch(() => {});
  await mgrLate.flushAgyConversationCleanups();
  assert.equal(lateRecords.length, 1);
  assert.equal(lateRecords[0].cid, "cid_late_with_env");
  assert.equal(lateRecords[0].env?.CUSTOM_LATE_ENV, "retained");
  assert.equal(lateRecords[0].env?.PATH, undefined);
});

function seedAgyArtifact(agyHome, cid, { pb = true, brain = true, brainContent = "artifact" } = {}) {
  const convDir = path.join(agyHome, "conversations");
  const brainDir = path.join(agyHome, "brain");
  const pbPath = path.join(convDir, `${cid}.pb`);
  const targetDir = path.join(brainDir, cid);
  if (pb) {
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(pbPath, "pb-data", "utf8");
  }
  if (brain) {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, "notes.md"), brainContent, "utf8");
  }
  return { convDir, brainDir, pbPath, targetDir };
}

test("brain cleanup: removes brain/<uuid> strictly after execAgy exits 0 and deletes .pb", async (t) => {
  const dir = makeTempDir();
  const agyHome = path.join(dir, "agy-home");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const uuidWithBrain = "11111111-2222-3333-4444-555555555555";
  const uuidNoBrain = "66666666-7777-8888-9999-000000000000";
  const a1 = seedAgyArtifact(agyHome, uuidWithBrain, { pb: true, brain: true });
  const a2 = seedAgyArtifact(agyHome, uuidNoBrain, { pb: true, brain: false });
  const logger = makeSilentLogger();
  const cleaner = new AgyConversationCleaner({
    agyHomeDir: agyHome,
    logger,
    execAgy: async (args) => {
      fs.rmSync(path.join(agyHome, "conversations", `${args[3]}.pb`), { force: true });
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  cleaner.schedule([uuidWithBrain, uuidNoBrain]);
  await cleaner.flush();

  assert.equal(fs.existsSync(a1.pbPath), false);
  assert.equal(fs.existsSync(a1.targetDir), false);
  assert.equal(fs.existsSync(a2.pbPath), false);
  const stats = cleaner.getStats();
  assert.equal(stats.cleaned, 2);
  assert.equal(stats.brainCleaned, 1);
  assert.equal(stats.brainSkippedPbExists, 0);
  assert.equal(stats.brainSkippedReferenced, 0);
  assert.equal(stats.brainSkippedUnsafe, 0);
  assert.equal(stats.brainFailed, 0);
  assert.equal(logger.warnings.length, 0);
});

test("brain cleanup: refuses removal when .pb remains, .pb lstat fails non-ENOENT, or execAgy exits non-zero", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case 1: execAgy exits 0 without deleting .pb
  const agyHome1 = path.join(dir, "home-pb-exists");
  const uuid1 = "aaaaaaaa-1111-2222-3333-444444444444";
  const art1 = seedAgyArtifact(agyHome1, uuid1, { pb: true, brain: true });
  const logger1 = makeSilentLogger();
  const cleaner1 = new AgyConversationCleaner({
    agyHomeDir: agyHome1,
    logger: logger1,
    execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  cleaner1.schedule([uuid1]);
  await cleaner1.flush();
  assert.equal(fs.existsSync(art1.targetDir), true);
  assert.equal(fs.existsSync(art1.pbPath), true);
  assert.equal(cleaner1.getStats().cleaned, 1);
  assert.equal(cleaner1.getStats().brainCleaned, 0);
  assert.equal(cleaner1.getStats().brainSkippedPbExists, 1);
  assert.equal(logger1.warnings.some((w) => w.includes(".pb still exists")), true);

  // Case 2: non-ENOENT lstat error on .pb path (ENOTDIR because `conversations` is a file)
  const agyHome2 = path.join(dir, "home-pb-enotdir");
  const uuid2 = "bbbbbbbb-1111-2222-3333-444444444444";
  const art2 = seedAgyArtifact(agyHome2, uuid2, { pb: false, brain: true });
  fs.writeFileSync(path.join(agyHome2, "conversations"), "not-a-dir", "utf8");
  const logger2 = makeSilentLogger();
  const cleaner2 = new AgyConversationCleaner({
    agyHomeDir: agyHome2,
    logger: logger2,
    execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  cleaner2.schedule([uuid2]);
  await cleaner2.flush();
  assert.equal(fs.existsSync(art2.targetDir), true);
  assert.equal(cleaner2.getStats().brainSkippedPbExists, 1);
  assert.equal(cleaner2.getStats().brainCleaned, 0);
  assert.equal(logger2.warnings.some((w) => w.includes("failed to verify .pb absence")), true);

  // Case 3: execAgy returns non-zero -> never touches brain/<uuid>
  const agyHome3 = path.join(dir, "home-nonzero");
  const uuid3 = "cccccccc-1111-2222-3333-444444444444";
  const art3 = seedAgyArtifact(agyHome3, uuid3, { pb: false, brain: true });
  const logger3 = makeSilentLogger();
  const cleaner3 = new AgyConversationCleaner({
    agyHomeDir: agyHome3,
    logger: logger3,
    execAgy: async () => ({ code: 2, stdout: "", stderr: "clean failed" }),
  });
  cleaner3.schedule([uuid3]);
  await cleaner3.flush();
  assert.equal(fs.existsSync(art3.targetDir), true);
  assert.equal(cleaner3.getStats().failed, 1);
  assert.equal(cleaner3.getStats().brainCleaned, 0);
  assert.equal(cleaner3.getStats().brainSkippedPbExists, 0);
});

test("brain cleanup: skips when re-referenced internally or externally during execAgy, and allows retry after release", async (t) => {
  const dir = makeTempDir();
  const agyHome = path.join(dir, "agy-home");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Internal re-reference via CollabChatManager during execAgy
  const uuidInt = "dddddddd-1111-2222-3333-444444444444";
  const artInt = seedAgyArtifact(agyHome, uuidInt, { pb: true, brain: true });
  const execGate = deferred();
  const execEntered = deferred();
  const mgr = new CollabChatManager({
    rootDir: dir,
    agyHomeDir: agyHome,
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args) => {
      const cid = args[3];
      fs.rmSync(path.join(agyHome, "conversations", `${cid}.pb`), { force: true });
      if (cid === uuidInt && !execEntered.settled) {
        execEntered.settled = true;
        execEntered.resolve();
        await execGate.promise;
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  const c1 = mgr.createChat({ title: "脑清理重引1", defaultCwd: dir });
  setMemberMeta(mgr, c1.id, c1.members[0].id, { conversationId: uuidInt });
  await mgr.deleteChat(c1.id);
  await execEntered.promise;
  // A new chat adopts uuidInt while execAgy is in flight
  const c2 = mgr.createChat({ title: "脑清理重引2", defaultCwd: dir });
  setMemberMeta(mgr, c2.id, c2.members[0].id, { conversationId: uuidInt });
  execGate.resolve();
  await mgr.flushAgyConversationCleanups();

  assert.equal(fs.existsSync(artInt.targetDir), true, "must preserve brain dir re-referenced internally during execAgy");
  assert.equal(mgr._agyCleaner.getStats().brainSkippedReferenced, 1);
  assert.equal(mgr._agyCleaner.getStats().brainCleaned, 0);

  // Deleting the last referencing chat must succeed (not poisoned in _cleanedIds)
  await mgr.deleteChat(c2.id);
  await mgr.flushAgyConversationCleanups();
  assert.equal(fs.existsSync(artInt.targetDir), false);
  assert.equal(mgr._agyCleaner.getStats().brainCleaned, 1);

  // External re-reference flipping true during execAgy
  const uuidExt = "eeeeeeee-1111-2222-3333-444444444444";
  const artExt = seedAgyArtifact(agyHome, uuidExt, { pb: true, brain: true });
  let extRef = false;
  const cleanerExt = new AgyConversationCleaner({
    agyHomeDir: agyHome,
    isConversationReferenced: () => extRef,
    logger: makeSilentLogger(),
    execAgy: async (args) => {
      fs.rmSync(path.join(agyHome, "conversations", `${args[3]}.pb`), { force: true });
      extRef = true;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  cleanerExt.schedule([uuidExt]);
  await cleanerExt.flush();
  assert.equal(fs.existsSync(artExt.targetDir), true, "must preserve brain dir re-referenced externally during execAgy");
  assert.equal(cleanerExt.getStats().brainSkippedReferenced, 1);
  assert.equal(cleanerExt.getStats().brainCleaned, 0);
});

test("brain cleanup: rejects symlinks, non-directory entries, and non-UUID conversationIds", async (t) => {
  const dir = makeTempDir();
  const agyHome = path.join(dir, "agy-home");
  const outsideDir = path.join(dir, "outside-precious");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, "keep.txt");
  fs.writeFileSync(outsideFile, "do-not-delete", "utf8");

  const brainDir = path.join(agyHome, "brain");
  fs.mkdirSync(brainDir, { recursive: true });
  const uuidSymlink = "12121212-3434-5656-7878-909090909090";
  const symlinkPath = path.join(brainDir, uuidSymlink);
  fs.symlinkSync(outsideDir, symlinkPath);

  const uuidFile = "23232323-3434-5656-7878-909090909090";
  const filePath = path.join(brainDir, uuidFile);
  fs.writeFileSync(filePath, "regular-file", "utf8");

  const nonUuid = "cid_not_a_uuid";
  const nonUuidDir = path.join(brainDir, nonUuid);
  fs.mkdirSync(nonUuidDir, { recursive: true });
  fs.writeFileSync(path.join(nonUuidDir, "stay.txt"), "stay", "utf8");

  const logger = makeSilentLogger();
  const cleaner = new AgyConversationCleaner({
    agyHomeDir: agyHome,
    logger,
    execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
  });

  cleaner.schedule([uuidSymlink, uuidFile, nonUuid]);
  await cleaner.flush();

  assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true, "symlink itself must not be removed");
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "do-not-delete", "symlink target contents must remain intact");
  assert.equal(fs.existsSync(filePath), true, "non-directory entry must not be removed");
  assert.equal(fs.existsSync(nonUuidDir), true, "non-UUID brain dir must never be removed");
  const stats = cleaner.getStats();
  assert.equal(stats.cleaned, 3);
  assert.equal(stats.brainSkippedUnsafe, 2);
  assert.equal(stats.brainCleaned, 0);
  assert.equal(logger.warnings.length, 2);
});

test("brain cleanup: defaults off with mock execAgy without agyHomeDir and honors envVars.HOME when enabled", async (t) => {
  const dir = makeTempDir();
  const wsHome = path.join(dir, "ws-home");
  const wsAgyHome = path.join(wsHome, ".gemini", "antigravity-cli");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const uuidDefaultOff = "34343434-5656-7878-9090-121212121212";
  const uuidHomeClean = "45454545-5656-7878-9090-121212121212";
  const uuidHomePbKept = "56565656-5656-7878-9090-121212121212";
  const artOff = seedAgyArtifact(wsAgyHome, uuidDefaultOff, { pb: false, brain: true });
  const artClean = seedAgyArtifact(wsAgyHome, uuidHomeClean, { pb: true, brain: true });
  const artKept = seedAgyArtifact(wsAgyHome, uuidHomePbKept, { pb: true, brain: true });

  const makeWsStore = () => ({
    getRaw() {
      return { id: "ws_home_test", folders: [dir], envVars: { HOME: wsHome } };
    },
    get() { return this.getRaw(); },
  });

  // 1. Mock execAgy without agyHomeDir / cleanupBrainDir: must disable brain deletion even with envVars.HOME
  const mgrDefaultOff = new CollabChatManager({
    rootDir: path.join(dir, "root-off"),
    workspaceStore: makeWsStore(),
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
    logger: makeSilentLogger(),
  });
  t.after(() => mgrDefaultOff.dispose());
  assert.equal(mgrDefaultOff._agyCleaner.cleanupBrainDir, false);
  const cOff = mgrDefaultOff.createChat({ title: "默认关脑清理", defaultCwd: dir, workspaceId: "ws_home_test" });
  setMemberMeta(mgrDefaultOff, cOff.id, cOff.members[0].id, { conversationId: uuidDefaultOff });
  await mgrDefaultOff.deleteChat(cOff.id);
  await mgrDefaultOff.flushAgyConversationCleanups();
  assert.equal(fs.existsSync(artOff.targetDir), true, "mock execAgy without agyHomeDir must not delete brain dir");
  assert.equal(mgrDefaultOff._agyCleaner.getStats().brainCleaned, 0);

  // 2. Explicit cleanupBrainDir: false overrides explicit agyHomeDir
  const cleanerForceOff = new AgyConversationCleaner({
    agyHomeDir: wsAgyHome,
    cleanupBrainDir: false,
    execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
    logger: makeSilentLogger(),
  });
  assert.equal(cleanerForceOff.cleanupBrainDir, false);
  cleanerForceOff.schedule([uuidDefaultOff]);
  await cleanerForceOff.flush();
  assert.equal(fs.existsSync(artOff.targetDir), true);

  // 3. Explicit cleanupBrainDir: true with no agyHomeDir resolves effective workspace envVars.HOME
  const mgrHomeOn = new CollabChatManager({
    rootDir: path.join(dir, "root-on"),
    cleanupBrainDir: true,
    workspaceStore: makeWsStore(),
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args, opts) => {
      const cid = args[3];
      if (cid === uuidHomeClean) {
        fs.rmSync(path.join(opts.env.HOME, ".gemini", "antigravity-cli", "conversations", `${cid}.pb`), { force: true });
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgrHomeOn.dispose());
  assert.equal(mgrHomeOn._agyCleaner.cleanupBrainDir, true);
  const cOn1 = mgrHomeOn.createChat({ title: "HOME清理成功", defaultCwd: dir, workspaceId: "ws_home_test" });
  const cOn2 = mgrHomeOn.createChat({ title: "HOME保留pb", defaultCwd: dir, workspaceId: "ws_home_test" });
  setMemberMeta(mgrHomeOn, cOn1.id, cOn1.members[0].id, { conversationId: uuidHomeClean });
  setMemberMeta(mgrHomeOn, cOn2.id, cOn2.members[0].id, { conversationId: uuidHomePbKept });
  await mgrHomeOn.deleteChat(cOn1.id);
  await mgrHomeOn.deleteChat(cOn2.id);
  await mgrHomeOn.flushAgyConversationCleanups();
  assert.equal(fs.existsSync(artClean.targetDir), false, "must remove brain/<uuid> resolved from envVars.HOME");
  assert.equal(fs.existsSync(artKept.targetDir), true, "must check .pb under envVars.HOME before deleting brain/<uuid>");
  assert.equal(mgrHomeOn._agyCleaner.getStats().brainCleaned, 1);
  assert.equal(mgrHomeOn._agyCleaner.getStats().brainSkippedPbExists, 1);
});

test("brain cleanup regression: TOCTOU .pb recreate and symlinked brain parent dir are blocked", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. .pb recreated during async isReferenced()
  const agyHome1 = path.join(dir, "home-pb-toctou");
  const uuid1 = "77777777-1111-1111-1111-111111111111";
  const art1 = seedAgyArtifact(agyHome1, uuid1, { pb: false, brain: true });
  const logger1 = makeSilentLogger();
  const cleaner1 = new AgyConversationCleaner({
    agyHomeDir: agyHome1,
    logger: logger1,
    execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
    isConversationReferenced: async () => {
      fs.mkdirSync(art1.convDir, { recursive: true });
      fs.writeFileSync(art1.pbPath, "recreated-pb", "utf8");
      return false;
    },
  });
  cleaner1.schedule([uuid1]);
  await cleaner1.flush();
  assert.equal(fs.existsSync(art1.targetDir), true, "must not remove brain dir if .pb is recreated during isReferenced()");
  assert.equal(cleaner1.getStats().brainSkippedPbExists, 1);
  assert.equal(cleaner1.getStats().brainCleaned, 0);
  assert.equal(cleaner1._cleanedIds.has(uuid1), false);

  // 2. <agyHome>/brain itself is a symlink to external directory
  const agyHome2 = path.join(dir, "home-sym-brain");
  const outsideBrain = path.join(dir, "outside-brain");
  const uuid2 = "88888888-1111-1111-1111-111111111111";
  fs.mkdirSync(agyHome2, { recursive: true });
  fs.mkdirSync(path.join(outsideBrain, uuid2), { recursive: true });
  const outsideFile = path.join(outsideBrain, uuid2, "outside.txt");
  fs.writeFileSync(outsideFile, "precious", "utf8");
  fs.symlinkSync(outsideBrain, path.join(agyHome2, "brain"));
  const logger2 = makeSilentLogger();
  const cleaner2 = new AgyConversationCleaner({
    agyHomeDir: agyHome2,
    logger: logger2,
    execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  cleaner2.schedule([uuid2]);
  await cleaner2.flush();
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "precious", "must not traverse symlinked brain/ parent dir");
  assert.equal(cleaner2.getStats().brainSkippedUnsafe, 1);
  assert.equal(cleaner2.getStats().brainCleaned, 0);
  assert.equal(logger2.warnings.some((w) => w.includes("parent dir")), true);

  // 3. <agyHome>/brain swapped to symlink during async isReferenced()
  const agyHome3 = path.join(dir, "home-swap-brain");
  const uuid3 = "99999999-1111-1111-1111-111111111111";
  const art3 = seedAgyArtifact(agyHome3, uuid3, { pb: false, brain: true });
  const outsideSwap = path.join(dir, "outside-swap");
  fs.mkdirSync(path.join(outsideSwap, uuid3), { recursive: true });
  const outsideSwapFile = path.join(outsideSwap, uuid3, "stay.txt");
  fs.writeFileSync(outsideSwapFile, "stay", "utf8");
  let swapped = false;
  const cleaner3 = new AgyConversationCleaner({
    agyHomeDir: agyHome3,
    logger: makeSilentLogger(),
    execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
    isConversationReferenced: async () => {
      if (!swapped) {
        swapped = true;
        fs.rmSync(art3.brainDir, { recursive: true, force: true });
        fs.symlinkSync(outsideSwap, art3.brainDir);
      }
      return false;
    },
  });
  cleaner3.schedule([uuid3]);
  await cleaner3.flush();
  assert.equal(fs.readFileSync(outsideSwapFile, "utf8"), "stay", "must catch brain/ parent dir swapped to symlink during isReferenced()");
  assert.equal(cleaner3.getStats().brainSkippedUnsafe, 1);
  assert.equal(cleaner3.getStats().brainCleaned, 0);
});

test("brain cleanup regression: abnormal execAgy results fail closed and brainFailed allows retry", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Abnormal execAgy return values fail closed
  const agyHome = path.join(dir, "home-abnormal");
  const cases = [
    { id: "aaaaaaaa-2222-2222-2222-222222222222", ret: undefined },
    { id: "bbbbbbbb-2222-2222-2222-222222222222", ret: null },
    { id: "cccccccc-2222-2222-2222-222222222222", ret: {} },
    { id: "dddddddd-2222-2222-2222-222222222222", ret: { code: null, signal: "SIGKILL" } },
    { id: "e0e0e0e0-2222-2222-2222-222222222222", ret: { code: 0, signal: "SIGTERM" } },
    { id: "f0f0f0f0-2222-2222-2222-222222222222", ret: { code: "0" } },
  ];
  for (const c of cases) seedAgyArtifact(agyHome, c.id, { pb: false, brain: true });
  const cleaner = new AgyConversationCleaner({
    agyHomeDir: agyHome,
    logger: makeSilentLogger(),
    execAgy: async (args) => cases.find((x) => x.id === args[3])?.ret,
  });
  cleaner.schedule(cases.map((c) => c.id));
  await cleaner.flush();
  for (const c of cases) {
    assert.equal(fs.existsSync(path.join(agyHome, "brain", c.id)), true, `abnormal return ${JSON.stringify(c.ret)} must not delete brain dir`);
  }
  assert.equal(cleaner.getStats().failed, cases.length);
  assert.equal(cleaner.getStats().cleaned, 0);
  assert.equal(cleaner.getStats().brainCleaned, 0);

  // 2. Transient brainFailed does not poison _cleanedIds (skip chmod check when running as root)
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    const agyHomeRetry = path.join(dir, "home-retry");
    const uuidRetry = "eeeeeeee-2222-2222-2222-222222222222";
    const artRetry = seedAgyArtifact(agyHomeRetry, uuidRetry, { pb: false, brain: true });
    const cleanerRetry = new AgyConversationCleaner({
      agyHomeDir: agyHomeRetry,
      logger: makeSilentLogger(),
      execAgy: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    fs.chmodSync(artRetry.brainDir, 0o500);
    try {
      cleanerRetry.schedule([uuidRetry]);
      await cleanerRetry.flush();
      assert.equal(cleanerRetry.getStats().brainFailed, 1);
      assert.equal(fs.existsSync(artRetry.targetDir), true);
      assert.equal(cleanerRetry._cleanedIds.has(uuidRetry), false);

      fs.chmodSync(artRetry.brainDir, 0o700);
      const queued = cleanerRetry.schedule([uuidRetry]);
      await cleanerRetry.flush();
      assert.equal(queued, 1, "retry after transient brainFailed must be accepted");
      assert.equal(fs.existsSync(artRetry.targetDir), false);
      assert.equal(cleanerRetry.getStats().brainCleaned, 1);
    } finally {
      try { fs.chmodSync(artRetry.brainDir, 0o700); } catch {}
    }
  }
});

test("brain cleanup regression: cold stub resolves envVars.HOME from disk sourceChat and skips empty HOME", async (t) => {
  const dir = makeTempDir();
  const wsHome = path.join(dir, "ws-home");
  const wsAgyHome = path.join(wsHome, ".gemini", "antigravity-cli");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const uuidCold = "20202020-2222-3333-4444-555555555555";
  const artCold = seedAgyArtifact(wsAgyHome, uuidCold, { pb: true, brain: true });
  const receivedEnvs = [];
  const mgr = new CollabChatManager({
    rootDir: path.join(dir, "root"),
    cleanupBrainDir: true,
    workspaceStore: {
      getRaw(id) {
        if (id === "ws_cold_home") return { id, folders: [dir], envVars: { HOME: wsHome } };
        if (id === "ws_blank_home") return { id, folders: [dir], envVars: { HOME: "   ", CUSTOM_KEEP: "1" } };
        return null;
      },
      get(id) { return this.getRaw(id); },
    },
    sessionFactory: makeFakeSessionFactory(),
    execAgy: async (args, opts) => {
      receivedEnvs.push({ cid: args[3], env: opts.env });
      if (opts.env?.HOME === wsHome) {
        fs.rmSync(path.join(wsAgyHome, "conversations", `${args[3]}.pb`), { force: true });
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  // 1. Cold _lazyStub missing workspaceId reads envVars.HOME from sourceChat on disk
  const coldChat = mgr.createChat({ title: "cold ws", defaultCwd: dir, workspaceId: "ws_cold_home" });
  const raw = mgr.getRawChat(coldChat.id);
  raw.members[0].conversationId = uuidCold;
  raw.status = "archived";
  mgr.chatStore.saveChat(raw);
  const idx = mgr.state.chats.findIndex((c) => c.id === coldChat.id);
  mgr.state.chats[idx] = { id: coldChat.id, status: "archived", updatedAt: raw.updatedAt, members: [], _lazyStub: true };
  mgr._chatById.set(coldChat.id, mgr.state.chats[idx]);

  await mgr.deleteChat(coldChat.id);
  await mgr.flushAgyConversationCleanups();
  assert.equal(receivedEnvs[0]?.env?.HOME, wsHome);
  assert.equal(fs.existsSync(artCold.targetDir), false);

  // 2. Empty/whitespace HOME is stripped instead of forwarded
  const blankChat = mgr.createChat({ title: "blank home", defaultCwd: dir, workspaceId: "ws_blank_home" });
  setMemberMeta(mgr, blankChat.id, blankChat.members[0].id, { conversationId: "cid_blank_home" });
  await mgr.deleteChat(blankChat.id);
  await mgr.flushAgyConversationCleanups();
  const blankRec = receivedEnvs.find((r) => r.cid === "cid_blank_home");
  assert.equal(blankRec?.env?.HOME, undefined);
  assert.equal(blankRec?.env?.CUSTOM_KEEP, "1");
});

test("brain cleanup regression: execAgyCli preserves SIGKILL signal as non-zero and blocks brain cleanup", async (t) => {
  const dir = makeTempDir();
  const agyHome = path.join(dir, "home-sigkill");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Direct execAgyCli contract check
  const direct = await execAgyCli(["-e", "process.kill(process.pid, 'SIGKILL')"], {
    agyBin: process.execPath,
    timeoutMs: 5000,
  });
  assert.equal(direct.code, 1);
  assert.equal(direct.signal, "SIGKILL");

  // 2. End-to-end cleaner using real execAgyCli with a fake agy binary that kills itself via SIGKILL
  const uuid = "a5a5a5a5-2222-3333-4444-555555555555";
  const art = seedAgyArtifact(agyHome, uuid, { pb: false, brain: true });
  const killerBin = path.join(dir, "fake-agy-sigkill");
  fs.writeFileSync(killerBin, "#!/bin/sh\nkill -KILL $$\n", { mode: 0o755 });
  const logger = makeSilentLogger();
  const cleaner = new AgyConversationCleaner({
    agyHomeDir: agyHome,
    resolveBin: () => killerBin,
    logger,
  });
  cleaner.schedule([uuid]);
  await cleaner.flush();

  assert.equal(fs.existsSync(art.targetDir), true, "SIGKILL-terminated agy must never delete brain/<uuid>");
  assert.equal(cleaner.getStats().failed, 1);
  assert.equal(cleaner.getStats().cleaned, 0);
  assert.equal(cleaner.getStats().brainCleaned, 0);
  assert.equal(logger.warnings.some((w) => w.includes("signal=SIGKILL")), true);
});

test("brain cleanup regression: _ensureMemberSession defers sync onConversationId until session exists", async (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const events = [];
  const closeGate = deferred();
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: (opts) => {
      const s = {
        alive: true,
        conversationId: "cid_sync_on_create",
        async sendTurn() { return { response: "ok", workLog: [] }; },
        async abortTurn() {},
        close() {
          events.push("session_close");
          this.alive = false;
        },
        async closeAndWait() {
          events.push("session_close_start");
          await closeGate.promise;
          this.alive = false;
          events.push("session_close_done");
        },
      };
      opts.onConversationId?.("cid_sync_on_create");
      return s;
    },
    execAgy: async (args) => {
      events.push(`exec:${args[3]}`);
      return { code: 0, stdout: "", stderr: "" };
    },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.dispose());

  const chat = mgr.createChat({ title: "sync conv", defaultCwd: dir });
  const dev = await addMember(mgr, chat.id, { role: "dev", label: "sync", cwd: dir });
  const key = mgr._runtimeKey(chat.id, dev.id);
  await mgr.removeMember(chat.id, dev.id);

  mgr._ensureMemberSession(chat, dev);
  assert.equal(mgr._sessions.has(key), false, "must not leak removed member session into _sessions");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["session_close_start"], "execAgy must wait for session closeAndWait before running");

  closeGate.resolve();
  await mgr.flushAgyConversationCleanups();
  assert.deepEqual(events, ["session_close_start", "session_close_done", "exec:cid_sync_on_create"]);
});
