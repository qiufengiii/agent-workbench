import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CollabChatManager, isTransientUpstreamError } from "../src/collab-chat-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "wb-collab-retry-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function createControllableSessionFactory(handler) {
  let seq = 0;
  return (opts) => {
    const defaultId = `fake-conv-${++seq}`;
    let closed = false;
    let pendingReject = null;
    const session = {
      alive: true,
      turnCount: 0,
      conversationId: opts.resumeConversationId || "",
      args: opts.args,
      resumeConversationId: opts.resumeConversationId || "",
      async sendTurn(prompt, timeoutMs, turnOpts = {}) {
        const res = await new Promise((resolve, reject) => {
          pendingReject = reject;
          const emitConv = (id) => {
            session.conversationId = String(id || "");
            opts.onConversationId?.(session.conversationId);
            turnOpts.onConversationId?.(session.conversationId);
          };
          Promise.resolve(
            handler({
              ...opts,
              session,
              prompt,
              defaultConversationId: opts.resumeConversationId || defaultId,
              emitConversationId: emitConv,
              onProgress: turnOpts.onProgress || (() => {}),
              isClosed: () => closed,
            }),
          ).then(
            (val) => {
              pendingReject = null;
              resolve(val);
            },
            (err) => {
              pendingReject = null;
              reject(err);
            },
          );
        });
        session.turnCount += 1;
        const convId =
          (typeof res === "object" && res?.conversation_id) ||
          session.conversationId ||
          opts.resumeConversationId ||
          defaultId;
        session.conversationId = convId;
        return typeof res === "string"
          ? { conversation_id: convId, response: res, workLog: [] }
          : { conversation_id: convId, workLog: [], ...res };
      },
      async abortTurn(reason = "aborted") {
        closed = true;
        session.alive = false;
        if (pendingReject) {
          const rej = pendingReject;
          pendingReject = null;
          const err = new Error(reason);
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      close() {
        closed = true;
        session.alive = false;
        if (pendingReject) {
          const rej = pendingReject;
          pendingReject = null;
          rej(new Error("agy stream-json session closed"));
        }
      },
      async closeAndWait() {
        session.close();
      },
    };
    return session;
  };
}

test("Failed turn on transient 503 preserves conversationId, writes meta.retry, and retryFailedMessage resumes original conversation", async (t) => {
  const dir = makeTempDir("wb-retry-503-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  let failNext = false;
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId, prompt, emitConversationId, onProgress }) => {
      calls.push({ resumeConversationId, prompt });
      if (calls.length === 1) {
        emitConversationId("conv-orig-503");
        return "首轮上下文已建立";
      }
      if (failNext) {
        onProgress({
          conversationId: "conv-orig-503",
          summary: "正在修改持久化模块",
          planSteps: [
            { title: "定位问题", status: "done" },
            { title: "编写修复", status: "active" },
          ],
          workLog: [
            { id: "w1", kind: "tool", toolName: "read_file", detail: "src/chat-store.mjs", state: "done", stepIndex: 1 },
          ],
        });
        const err = new Error("stream disconnected before completion: Service temporarily unavailable (503: you can retry your request)");
        err.streamError = true;
        err.conversationId = "conv-orig-503";
        throw err;
      }
      return "已基于原会话续跑完成持久化修复";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "503 重试测试", defaultCwd: dir });
  const modId = chat.members[0].id;
  await mgr.sendOwnerMessage(chat.id, "先熟悉一下持久化模块");
  assert.equal(mgr.getRawChat(chat.id).members[0].conversationId, "conv-orig-503");

  // Force next turn to launch a fresh session via --resume (simulating closed session / restart)
  const key = mgr._runtimeKey(chat.id, modId);
  mgr._sessions.get(key)?.close();
  mgr._sessions.delete(key);

  failNext = true;
  await mgr.sendOwnerMessage(chat.id, "修复持久化落盘异常");

  const afterFail = mgr.getRawChat(chat.id);
  // Transient 503 must NOT wipe member.conversationId
  assert.equal(afterFail.members[0].conversationId, "conv-orig-503");
  assert.equal(afterFail.members[0].status, "error");
  assert.equal(
    afterFail.timeline.some((e) => e.meta?.eventType === "collab_recovery_resume_fallback"),
    false,
  );

  const failedMsg = [...afterFail.timeline].reverse().find((m) => m.kind === "member" && m.level === "error");
  assert.ok(failedMsg, "should record failed member timeline item");
  assert.equal(failedMsg.subtitle, "执行失败");
  assert.equal(failedMsg.meta?.retry?.conversationId, "conv-orig-503");
  assert.equal(failedMsg.meta?.retry?.triggerText, "修复持久化落盘异常");
  assert.equal(failedMsg.meta?.retry?.senderLabel, "我");
  assert.equal(failedMsg.meta?.retry?.provider, "agy");

  failNext = false;
  const retryRes = await mgr.retryFailedMessage(chat.id, failedMsg.id);
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.retried, true);
  assert.equal(retryRes.reusedConversationId, true);
  assert.equal(retryRes.conversationId, "conv-orig-503");
  assert.equal(retryRes.chat.members[0].status, "running");
  assert.equal(retryRes.chat.members[0].runtime.busy, true);

  await retryRes._turnPromise;

  assert.equal(calls.length, 3);
  assert.equal(calls[2].resumeConversationId, "conv-orig-503");
  assert.match(calls[2].prompt, /手动重试/);
  assert.match(calls[2].prompt, /503/);
  assert.match(calls[2].prompt, /修复持久化落盘异常/);
  assert.match(calls[2].prompt, /src\/chat-store\.mjs/);

  const finalChat = mgr.getChat(chat.id);
  assert.equal(finalChat.members[0].status, "idle");
  assert.equal(finalChat.members[0].conversationId, "conv-orig-503");
  assert.equal(
    finalChat.timeline.some((e) => e.meta?.eventType === "collab_message_retry" && e.meta?.sourceMsgId === failedMsg.id),
    true,
  );
  assert.equal(
    finalChat.timeline.some((e) => e.kind === "member" && e.text.includes("已基于原会话续跑完成持久化修复")),
    true,
  );
});

test("External provider (codex) transient 503 preserves conversationId and retryFailedMessage passes original resumeId", async (t) => {
  const dir = makeTempDir("wb-retry-codex-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const providerCalls = [];
  let shouldFail = false;
  const mockProviderRegistry = {
    async run(opts) {
      providerCalls.push({ provider: opts.provider, resumeId: opts.resumeId, prompt: opts.prompt });
      if (providerCalls.length === 1) {
        return { conversationId: "thread-codex-777", response: "首轮完成", workLog: [] };
      }
      if (shouldFail) {
        const err = new Error("stream disconnected before completion: upstream proxy: Service temporarily unavailable (503)");
        err.conversationId = "thread-codex-777";
        err.workLog = [{ id: "cw1", kind: "tool", toolName: "bash", detail: "npm test", state: "done", stepIndex: 1 }];
        throw err;
      }
      return { conversationId: "thread-codex-777", response: "Codex 原会话续跑成功", workLog: [] };
    },
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    providerRegistry: mockProviderRegistry,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "Codex 503 测试", defaultCwd: dir, provider: "codex" });
  await mgr.sendOwnerMessage(chat.id, "初始化分析");
  assert.equal(mgr.getRawChat(chat.id).members[0].conversationId, "thread-codex-777");

  shouldFail = true;
  await mgr.sendOwnerMessage(chat.id, "继续跑测试并修复");

  const raw = mgr.getRawChat(chat.id);
  assert.equal(raw.members[0].conversationId, "thread-codex-777");
  const failedMsg = [...raw.timeline].reverse().find((m) => m.kind === "member" && m.level === "error");
  assert.ok(failedMsg);

  shouldFail = false;
  const retryRes = await mgr.retryFailedMessage(chat.id, failedMsg.id);
  await retryRes._turnPromise;

  assert.equal(providerCalls.length, 3);
  assert.equal(providerCalls[2].provider, "codex");
  assert.equal(providerCalls[2].resumeId, "thread-codex-777");
  assert.match(providerCalls[2].prompt, /继续跑测试并修复/);
});

test("Legacy failed message without meta.retry still retries using member.conversationId and inferred context", async (t) => {
  const dir = makeTempDir("wb-retry-legacy-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId, prompt }) => {
      calls.push({ resumeConversationId, prompt });
      return "历史失败消息已续跑成功";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "旧消息兼容测试", defaultCwd: dir });
  const raw = mgr.getRawChat(chat.id);
  const { member: dev } = await mgr.inviteMember(chat.id, {
    role: "dev",
    label: "研发·定时任务",
    specialty: "定时任务",
  });
  const rawDev = raw.members.find((m) => m.id === dev.id);
  rawDev.conversationId = "conv-legacy-888";
  rawDev.currentTask = "修复定时任务并发锁泄漏";
  rawDev.status = "error";

  // Append a historical failed message with NO meta.retry field
  const legacyMsg = mgr._appendTimeline(raw, {
    kind: "member",
    sender: { memberId: rawDev.id, role: "dev", label: rawDev.label, roleTag: "研发" },
    subtitle: "执行失败",
    text: "stream disconnected before completion (503)",
    workLog: [{ id: "lw1", kind: "tool", toolName: "edit_file", detail: "src/automation-runner.mjs", state: "done", stepIndex: 1 }],
    meta: { elapsedMs: 1692000 },
    level: "error",
  });

  const retryRes = await mgr.retryFailedMessage(chat.id, legacyMsg.id);
  assert.equal(retryRes.reusedConversationId, true);
  assert.equal(retryRes.conversationId, "conv-legacy-888");
  await retryRes._turnPromise;

  assert.equal(calls.length, 1);
  assert.equal(calls[0].resumeConversationId, "conv-legacy-888");
  assert.match(calls[0].prompt, /修复定时任务并发锁泄漏/);
  assert.match(calls[0].prompt, /src\/automation-runner\.mjs/);
  assert.equal(mgr.getChat(chat.id).members.find((m) => m.id === rawDev.id).status, "idle");
});

test("Manual retry falls back cleanly when backend rejects expired conversationId while keeping failed workLog summary", async (t) => {
  const dir = makeTempDir("wb-retry-fallback-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const attempts = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId, prompt, emitConversationId }) => {
      attempts.push({ resumeConversationId, prompt });
      if (resumeConversationId === "conv-expired-404") {
        const err = new Error("session conversation not found on backend");
        err.streamError = true;
        throw err;
      }
      emitConversationId("conv-new-fallback-202");
      return "降级重建上下文后完成交付";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "重试降级测试", defaultCwd: dir });
  const raw = mgr.getRawChat(chat.id);
  const mod = raw.members[0];
  mod.conversationId = "conv-expired-404";
  mod.status = "error";

  const failedMsg = mgr._appendTimeline(raw, {
    kind: "member",
    sender: { memberId: mod.id, role: "moderator", label: mod.label, roleTag: "主管理" },
    subtitle: "执行失败",
    text: "Service temporarily unavailable (503)",
    workLog: [{ id: "fw1", kind: "tool", toolName: "read_file", detail: "src/admin-server.mjs", state: "done", stepIndex: 1 }],
    meta: {
      retry: {
        triggerText: "排查网关路由冲突",
        senderLabel: "我",
        conversationId: "conv-expired-404",
        provider: "agy",
      },
    },
    level: "error",
  });

  const retryRes = await mgr.retryFailedMessage(chat.id, failedMsg.id);
  await retryRes._turnPromise;

  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].resumeConversationId, "conv-expired-404");
  assert.equal(attempts[1].resumeConversationId, "");
  assert.match(attempts[1].prompt, /排查网关路由冲突/);
  assert.match(attempts[1].prompt, /src\/admin-server\.mjs/);
  assert.equal(mgr.getChat(chat.id).members[0].conversationId, "conv-new-fallback-202");
});

test("retryFailedMessage validates busy state, non-error messages, removed members, archived chats, and provider switches", async (t) => {
  const dir = makeTempDir("wb-retry-guards-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let releaseTurn = null;
  const calls = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId }) => {
      calls.push({ resumeConversationId });
      await new Promise((resolve) => {
        releaseTurn = resolve;
      });
      return "done";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "守卫校验测试", defaultCwd: dir });
  const raw = mgr.getRawChat(chat.id);
  const mod = raw.members[0];

  const normalMsg = mgr._appendTimeline(raw, {
    kind: "member",
    sender: { memberId: mod.id, role: "moderator", label: mod.label, roleTag: "主管理" },
    text: "正常回复",
  });
  await assert.rejects(
    () => mgr.retryFailedMessage(chat.id, normalMsg.id),
    (err) => err.statusCode === 400,
  );

  // Failed message belonging to a removed member -> 404
  const ghostFailedMsg = mgr._appendTimeline(raw, {
    kind: "member",
    sender: { memberId: "mem_removed_ghost", role: "dev", label: "已离群研发", roleTag: "研发" },
    subtitle: "执行失败",
    text: "503",
    level: "error",
  });
  await assert.rejects(
    () => mgr.retryFailedMessage(chat.id, ghostFailedMsg.id),
    (err) => err.statusCode === 404,
  );

  // Provider switch safety: old failed msg was codex, member is now agy -> must NOT reuse codex conversationId
  mod.provider = "agy";
  mod.conversationId = "";
  const crossProviderFailedMsg = mgr._appendTimeline(raw, {
    kind: "member",
    sender: { memberId: mod.id, role: "moderator", label: mod.label, roleTag: "主管理" },
    subtitle: "执行失败",
    text: "503",
    meta: {
      retry: {
        triggerText: "跨引擎安全测试",
        senderLabel: "我",
        conversationId: "thread-codex-incompatible",
        provider: "codex",
      },
    },
    level: "error",
  });

  const retryRes = await mgr.retryFailedMessage(chat.id, crossProviderFailedMsg.id);
  assert.equal(retryRes.reusedConversationId, false);
  assert.equal(retryRes.conversationId, "");

  // While member is running, retrying again must be rejected with 409
  await assert.rejects(
    () => mgr.retryFailedMessage(chat.id, crossProviderFailedMsg.id),
    (err) => err.statusCode === 409,
  );

  await waitFor(() => typeof releaseTurn === "function");
  assert.equal(calls[0].resumeConversationId, "");
  releaseTurn();
  await retryRes._turnPromise;

  // Archived chat -> 400
  mgr.updateChat(chat.id, { status: "archived" });
  await assert.rejects(
    () => mgr.retryFailedMessage(chat.id, crossProviderFailedMsg.id),
    (err) => err.statusCode === 400,
  );
});

test("Retrying a failed worker inside an active parallel batch reattaches the task and preserves fan-in callback", async (t) => {
  const dir = makeTempDir("wb-retry-batch-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let failA = true;
  let dispatched = false;
  let releaseB = null;
  let fanInReceived = false;

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ role, prompt, memberId }) => {
      if (role === "moderator") {
        if (prompt.includes("[并行分工批次汇总")) {
          fanInReceived = true;
          return "批次全部完成，已汇总";
        }
        if (!dispatched) {
          dispatched = true;
          return [
            "启动并行批次。",
            "```group-actions",
            JSON.stringify([
              {
                type: "allocate_roles",
                planTitle: "重试批次衔接测试",
                notifyOnAllDone: true,
                workers: [
                  { role: "dev", label: "研发·A", specialty: "A", task: "完成模块 A" },
                  { role: "qa", label: "测试·B", specialty: "B", task: "完成测试 B" },
                ],
              },
            ]),
            "```",
          ].join("\n");
        }
        return "收到成员异常上报，等待重试或处理";
      }
      if (role === "dev" && failA) {
        failA = false;
        const err = new Error("stream disconnected before completion (503)");
        err.streamError = true;
        err.conversationId = `conv-${memberId}`;
        throw err;
      }
      if (role === "qa") {
        await new Promise((resolve) => {
          releaseB = resolve;
        });
        return "测试 B 通过";
      }
      return "模块 A 重试成功";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "批次重试测试", defaultCwd: dir });
  await mgr.sendOwnerMessage(chat.id, "开始并行执行");

  // Wait until Worker A fails while Worker B is still running (batch remains running)
  await waitFor(() => {
    const raw = mgr.getRawChat(chat.id);
    const devA = raw.members.find((m) => m.label === "研发·A");
    return (
      devA?.status === "error" &&
      raw.activeDispatch?.status === "running" &&
      typeof releaseB === "function"
    );
  });

  const rawBefore = mgr.getRawChat(chat.id);
  const devA = rawBefore.members.find((m) => m.label === "研发·A");
  const failedMsgA = [...rawBefore.timeline].reverse().find(
    (m) => m.kind === "member" && m.level === "error" && m.sender?.memberId === devA.id,
  );
  assert.ok(failedMsgA);
  assert.equal(failedMsgA.meta?.retry?.batchId, rawBefore.activeDispatch.id);

  // Retry Worker A while batch is still active
  const retryRes = await mgr.retryFailedMessage(chat.id, failedMsgA.id);
  assert.equal(retryRes.batchReattached, true);
  assert.equal(retryRes.reusedConversationId, true);
  assert.equal(retryRes.conversationId, `conv-${devA.id}`);

  // Let Worker A finish and then release Worker B
  await retryRes._turnPromise;
  releaseB();

  await waitFor(() => fanInReceived && mgr.getRawChat(chat.id).activeDispatch?.status === "completed");
  const finalRaw = mgr.getRawChat(chat.id);
  assert.equal(finalRaw.activeDispatch.status, "completed");
  assert.equal(finalRaw.activeDispatch.tasks.every((tk) => tk.status === "done"), true);
});

test("Retrying a failed worker after its parallel batch already finalized runs standalone without reopening the batch", async (t) => {
  const dir = makeTempDir("wb-retry-batch-done-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let failA = true;
  let dispatched = false;
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ role, prompt, memberId }) => {
      if (role === "moderator") {
        if (!dispatched) {
          dispatched = true;
          return [
            "派发任务。",
            "```group-actions",
            JSON.stringify([
              {
                type: "allocate_roles",
                planTitle: "已结束批次重试测试",
                notifyOnAllDone: false,
                workers: [{ role: "dev", label: "研发·单任务", specialty: "单任务", task: "执行单任务" }],
              },
            ]),
            "```",
          ].join("\n");
        }
        return "已知晓";
      }
      if (failA) {
        failA = false;
        const err = new Error("Service temporarily unavailable (503)");
        err.streamError = true;
        err.conversationId = `conv-fin-${memberId}`;
        throw err;
      }
      return "独立续跑完成";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "已结束批次测试", defaultCwd: dir });
  await mgr.sendOwnerMessage(chat.id, "开始单任务批次");

  await waitFor(() => mgr.getRawChat(chat.id).activeDispatch?.status === "partial_failed");
  const raw = mgr.getRawChat(chat.id);
  const dev = raw.members.find((m) => m.label === "研发·单任务");
  const failedMsg = [...raw.timeline].reverse().find(
    (m) => m.kind === "member" && m.level === "error" && m.sender?.memberId === dev.id,
  );
  assert.ok(failedMsg);

  const retryRes = await mgr.retryFailedMessage(chat.id, failedMsg.id);
  assert.equal(retryRes.batchReattached, false);
  assert.equal(retryRes.reusedConversationId, true);
  assert.equal(retryRes.conversationId, `conv-fin-${dev.id}`);
  await retryRes._turnPromise;

  assert.equal(mgr.getRawChat(chat.id).activeDispatch.status, "partial_failed");
  assert.equal(mgr.getChat(chat.id).members.find((m) => m.id === dev.id).status, "idle");
});

test("Admin REST API POST /api/chats/:chatId/messages/:msgId/retry returns 200, 409 when busy, 404/400 on invalid inputs", async (t) => {
  const dir = makeTempDir("wb-retry-http-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      collab: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0, autoResumeOnStartup: false },
    }),
  );

  let releaseRetry = null;
  const receivedResumes = [];
  const admin = createAdminServer({
    rootDir: dir,
    configPath: cfgPath,
    host: "127.0.0.1",
    port: 0,
    tunnelPort: 0,
    autoStartBridge: false,
    disableLocalPlugins: true,
    chatSessionFactory: createControllableSessionFactory(async ({ resumeConversationId, prompt }) => {
      receivedResumes.push({ resumeConversationId, prompt });
      await new Promise((resolve) => {
        releaseRetry = resolve;
      });
      return "HTTP API 重试成功";
    }),
    logger: makeSilentLogger(),
  });
  await admin.start();
  t.after(() => admin.stop());

  const addr = admin.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const chat = admin.collabChats.createChat({ title: "HTTP 重试接口测试", defaultCwd: dir });
  const raw = admin.collabChats.getRawChat(chat.id);
  const mod = raw.members[0];
  mod.conversationId = "conv-http-999";
  mod.status = "error";

  const normalMsg = admin.collabChats._appendTimeline(raw, {
    kind: "member",
    sender: { memberId: mod.id, role: "moderator", label: mod.label, roleTag: "主管理" },
    text: "普通消息",
  });
  const failedMsg = admin.collabChats._appendTimeline(raw, {
    kind: "member",
    sender: { memberId: mod.id, role: "moderator", label: mod.label, roleTag: "主管理" },
    subtitle: "执行失败",
    text: "Service temporarily unavailable (503)",
    meta: {
      retry: {
        triggerText: "检查接口响应格式",
        senderLabel: "我",
        conversationId: "conv-http-999",
        provider: "agy",
      },
    },
    level: "error",
  });

  // 404 for unknown message
  const res404 = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages/msg_not_found/retry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(res404.status, 404);

  // 400 for non-error message
  const res400 = await fetch(
    `${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages/${encodeURIComponent(normalMsg.id)}/retry`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
  );
  assert.equal(res400.status, 400);

  // 200 for valid failed message retry
  const res200 = await fetch(
    `${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages/${encodeURIComponent(failedMsg.id)}/retry`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
  );
  assert.equal(res200.status, 200);
  const data200 = await res200.json();
  assert.equal(data200.ok, true);
  assert.equal(data200.retried, true);
  assert.equal(data200.reusedConversationId, true);
  assert.equal(data200.conversationId, "conv-http-999");
  assert.equal(data200.chat.members[0].runtime.busy, true);
  assert.equal("_turnPromise" in data200, false);

  // 409 when member is currently running
  const res409 = await fetch(
    `${baseUrl}/api/chats/${encodeURIComponent(chat.id)}/messages/${encodeURIComponent(failedMsg.id)}/retry`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
  );
  assert.equal(res409.status, 409);

  await waitFor(() => typeof releaseRetry === "function");
  assert.equal(receivedResumes[0].resumeConversationId, "conv-http-999");
  releaseRetry();

  await waitFor(() => admin.collabChats.getChat(chat.id).members[0].status === "idle");
});

test("Regression #1: retryFailedMessage never resurrects cleared or cross-chat conversationId after fork, reset, or compact", async (t) => {
  const dir = makeTempDir("wb-retry-lifecycle-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const resumeCalls = [];
  let seq = 0;
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ chatId, resumeConversationId, prompt }) => {
      resumeCalls.push({ chatId, resumeConversationId, prompt });
      return { conversation_id: resumeConversationId || `conv-fresh-${++seq}`, response: "新会话续跑完成" };
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const sourceChat = mgr.createChat({ title: "会话边界回归测试", defaultCwd: dir });
  const rawSource = mgr.getRawChat(sourceChat.id);
  const mod = rawSource.members[0];
  mod.conversationId = "conv-source-original-111";
  mod.status = "error";

  const failedMsg = mgr._appendTimeline(rawSource, {
    kind: "member",
    sender: { memberId: mod.id, role: "moderator", label: mod.label, roleTag: "主管理" },
    subtitle: "执行失败",
    text: "Service temporarily unavailable (503)",
    meta: {
      retry: {
        triggerText: "排查分叉与重置边界",
        senderLabel: "我",
        conversationId: "conv-source-original-111",
        batchId: "batch_source_99",
        batchTaskId: "task_source_99",
        provider: "agy",
      },
    },
    level: "error",
  });

  // Case A: forkChat -> forked timeline strips source conversationId/batchId and retrying starts fresh without cross-chat reuse
  const { chat: forkedApiChat } = mgr.forkChat(sourceChat.id, { messageId: failedMsg.id, title: "分叉对话" });
  const rawForked = mgr.getRawChat(forkedApiChat.id);
  const forkedFailedMsg = rawForked.timeline.find((m) => m.id === failedMsg.id);
  assert.ok(forkedFailedMsg);
  assert.equal(forkedFailedMsg.meta?.retry?.conversationId, undefined);
  assert.equal(forkedFailedMsg.meta?.retry?.batchId, undefined);
  assert.equal(forkedFailedMsg.meta?.retry?.batchTaskId, undefined);
  // Even if legacy forked JSON still had meta.retry.conversationId on disk, retryFailedMessage must not resurrect it
  forkedFailedMsg.meta.retry.conversationId = "conv-source-original-111";

  const forkRetry = await mgr.retryFailedMessage(forkedApiChat.id, failedMsg.id);
  assert.equal(forkRetry.reusedConversationId, false);
  assert.equal(forkRetry.conversationId, "");
  await forkRetry._turnPromise;
  assert.equal(resumeCalls[resumeCalls.length - 1].chatId, forkedApiChat.id);
  assert.equal(resumeCalls[resumeCalls.length - 1].resumeConversationId, "");
  assert.notEqual(mgr.getRawChat(forkedApiChat.id).members[0].conversationId, "conv-source-original-111");

  // Case B: resetMemberContext -> clears conversationId; retrying older failedMsg must NOT resurrect old conversationId
  await mgr.resetMemberContext(sourceChat.id, mod.id);
  assert.equal(mgr.getRawChat(sourceChat.id).members[0].conversationId, "");
  const resetRetry = await mgr.retryFailedMessage(sourceChat.id, failedMsg.id);
  assert.equal(resetRetry.reusedConversationId, false);
  assert.equal(resetRetry.conversationId, "");
  await resetRetry._turnPromise;
  assert.equal(resumeCalls[resumeCalls.length - 1].chatId, sourceChat.id);
  assert.equal(resumeCalls[resumeCalls.length - 1].resumeConversationId, "");
  assert.notEqual(mgr.getRawChat(sourceChat.id).members[0].conversationId, "conv-source-original-111");

  // Case C: compactMemberContext -> clears conversationId & stores compactedSummary; retrying must NOT resurrect old conversationId
  const prevCompactedConv = mgr.getRawChat(sourceChat.id).members[0].conversationId;
  assert.ok(prevCompactedConv);
  await mgr.compactMemberContext(sourceChat.id, { memberId: mod.id });
  assert.equal(mgr.getRawChat(sourceChat.id).members[0].conversationId, "");
  assert.ok(mgr.getRawChat(sourceChat.id).members[0].compactedSummary);

  const compactRetry = await mgr.retryFailedMessage(sourceChat.id, failedMsg.id);
  assert.equal(compactRetry.reusedConversationId, false);
  assert.equal(compactRetry.conversationId, "");
  await compactRetry._turnPromise;
  const lastCompactCall = resumeCalls[resumeCalls.length - 1];
  assert.equal(lastCompactCall.resumeConversationId, "");
  assert.match(lastCompactCall.prompt, /上下文压缩交接摘要/);
  assert.notEqual(mgr.getRawChat(sourceChat.id).members[0].conversationId, "conv-source-original-111");
  assert.notEqual(mgr.getRawChat(sourceChat.id).members[0].conversationId, prevCompactedConv);
});

test("Regression #2: isTransientUpstreamError rejects bare 500 and corrupted-session errors so --resume fallback works", async (t) => {
  // Direct classifier assertions
  assert.equal(isTransientUpstreamError(new Error("HTTP 500 Internal Server Error")), false);
  assert.equal(isTransientUpstreamError(new Error("API error (500): failed to resume session conv-bad")), false);
  assert.equal(isTransientUpstreamError(new Error("500: conversation not found on backend")), false);
  assert.equal(isTransientUpstreamError(new Error("session expired (503)")), false);
  assert.equal(isTransientUpstreamError(new Error("stream disconnected: conversation not found")), false);
  assert.equal(isTransientUpstreamError(new Error("syntax error near line 503")), false);

  assert.equal(
    isTransientUpstreamError(
      new Error("stream disconnected before completion: Service temporarily unavailable (503: you can retry your request)"),
    ),
    true,
  );
  assert.equal(isTransientUpstreamError(new Error("HTTP 502 Bad Gateway")), true);
  assert.equal(isTransientUpstreamError(new Error("status=504 Gateway Timeout")), true);
  assert.equal(isTransientUpstreamError(new Error("429 Too Many Requests")), true);
  assert.equal(isTransientUpstreamError(new Error("read ECONNRESET")), true);
  assert.equal(isTransientUpstreamError(Object.assign(new Error("turn timed out"), { timedOut: true })), true);

  // End-to-end check: resumed session failing with HTTP 500 (0 progress) triggers --resume fallback to fresh session
  const dir = makeTempDir("wb-retry-500-fallback-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const attempts = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ resumeConversationId, emitConversationId }) => {
      attempts.push(resumeConversationId);
      if (resumeConversationId === "conv-broken-500") {
        const err = new Error("HTTP 500 Internal Server Error while restoring session state");
        err.streamError = true;
        throw err;
      }
      emitConversationId("conv-clean-after-500");
      return "已自动降级为新会话完成执行";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "500 降级回归测试", defaultCwd: dir });
  mgr.getRawChat(chat.id).members[0].conversationId = "conv-broken-500";
  await mgr.sendOwnerMessage(chat.id, "继续执行任务");

  assert.deepEqual(attempts, ["conv-broken-500", ""]);
  assert.equal(mgr.getChat(chat.id).members[0].conversationId, "conv-clean-after-500");
  assert.equal(
    mgr.getChat(chat.id).timeline.some((e) => e.meta?.eventType === "collab_recovery_resume_fallback"),
    true,
  );
});

test("Regression #3: retrying an old finalized-batch or non-batch failure never hijacks a newer running batch task", async (t) => {
  const dir = makeTempDir("wb-retry-batch-no-hijack-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let dispatchRound = 0;
  let failDevRound1 = true;
  let failDevRound2 = true;
  let releaseQaRound2 = null;

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory: createControllableSessionFactory(async ({ role, prompt }) => {
      if (role === "moderator") {
        if (prompt.includes("启动第一批") && dispatchRound === 0) {
          dispatchRound = 1;
          return [
            "派发批次1",
            "```group-actions",
            JSON.stringify([
              {
                type: "allocate_roles",
                planTitle: "旧批次一",
                notifyOnAllDone: false,
                workers: [{ role: "dev", label: "研发·复用", specialty: "核心", task: "旧批次任务一" }],
              },
            ]),
            "```",
          ].join("\n");
        }
        if (prompt.includes("启动第二批") && dispatchRound === 1) {
          dispatchRound = 2;
          return [
            "派发批次2",
            "```group-actions",
            JSON.stringify([
              {
                type: "allocate_roles",
                planTitle: "新批次二",
                notifyOnAllDone: false,
                workers: [
                  { role: "dev", label: "研发·复用", specialty: "核心", task: "新批次任务二" },
                  { role: "qa", label: "测试·并发", specialty: "验收", task: "新批次测试二" },
                ],
              },
            ]),
            "```",
          ].join("\n");
        }
        return "主管理已知晓";
      }
      if (role === "dev") {
        if (dispatchRound === 1 && failDevRound1) {
          failDevRound1 = false;
          const err = new Error("Service temporarily unavailable (503)");
          err.streamError = true;
          throw err;
        }
        if (dispatchRound === 2 && failDevRound2) {
          failDevRound2 = false;
          const err = new Error("Service temporarily unavailable (503)");
          err.streamError = true;
          throw err;
        }
        return "研发续跑完成";
      }
      if (role === "qa") {
        await new Promise((resolve) => {
          releaseQaRound2 = resolve;
        });
        return "测试二完成";
      }
      return "ok";
    }),
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "防批次劫持回归测试", defaultCwd: dir });

  // Batch 1 runs and finalizes as partial_failed
  await mgr.sendOwnerMessage(chat.id, "启动第一批");
  await waitFor(() => mgr.getRawChat(chat.id).activeDispatch?.status === "partial_failed");
  const rawAfterB1 = mgr.getRawChat(chat.id);
  const dev = rawAfterB1.members.find((m) => m.label === "研发·复用");
  const batch1Id = rawAfterB1.activeDispatch.id;
  const oldBatchFailedMsg = [...rawAfterB1.timeline].reverse().find(
    (m) => m.kind === "member" && m.level === "error" && m.sender?.memberId === dev.id,
  );
  assert.ok(oldBatchFailedMsg);
  assert.equal(oldBatchFailedMsg.meta?.retry?.batchId, batch1Id);

  // Also inject a legacy failed message (without meta.retry) timestamped before batch 2
  const oldLegacyFailedMsg = mgr._appendTimeline(rawAfterB1, {
    ts: Date.now() - 60_000,
    kind: "member",
    sender: { memberId: dev.id, role: "dev", label: dev.label, roleTag: "研发" },
    subtitle: "执行失败",
    text: "old legacy 503",
    level: "error",
  });

  // Also inject a non-batch failed message (with meta.retry but no batchId)
  const nonBatchFailedMsg = mgr._appendTimeline(rawAfterB1, {
    kind: "member",
    sender: { memberId: dev.id, role: "dev", label: dev.label, roleTag: "研发" },
    subtitle: "执行失败",
    text: "standalone 503",
    meta: { retry: { triggerText: "独立临时任务", senderLabel: "我", provider: "agy" } },
    level: "error",
  });

  // Start Batch 2 where the same dev fails while qa is still running -> batch 2 stays "running"
  await mgr.sendOwnerMessage(chat.id, "启动第二批");
  await waitFor(() => {
    const raw = mgr.getRawChat(chat.id);
    const devTask = raw.activeDispatch?.tasks?.find((tk) => tk.memberId === dev.id);
    return (
      raw.activeDispatch?.id !== batch1Id &&
      raw.activeDispatch?.status === "running" &&
      devTask?.status === "error" &&
      typeof releaseQaRound2 === "function"
    );
  });

  const rawBeforeRetry = mgr.getRawChat(chat.id);
  const batch2 = rawBeforeRetry.activeDispatch;
  const batch2DevTask = batch2.tasks.find((tk) => tk.memberId === dev.id);
  assert.equal(batch2DevTask.status, "error");

  // 1) Retrying old Batch 1 failed message MUST NOT hijack Batch 2's error task
  const retryOldBatch = await mgr.retryFailedMessage(chat.id, oldBatchFailedMsg.id);
  assert.equal(retryOldBatch.batchReattached, false);
  assert.equal(batch2DevTask.status, "error");
  await retryOldBatch._turnPromise;
  assert.equal(batch2DevTask.status, "error");

  // 2) Retrying standalone non-batch failed message MUST NOT hijack Batch 2's error task
  const retryStandalone = await mgr.retryFailedMessage(chat.id, nonBatchFailedMsg.id);
  assert.equal(retryStandalone.batchReattached, false);
  assert.equal(batch2DevTask.status, "error");
  await retryStandalone._turnPromise;
  assert.equal(batch2DevTask.status, "error");

  // 3) Retrying old legacy failed message (without meta.retry) MUST NOT hijack Batch 2's error task
  const retryOldLegacy = await mgr.retryFailedMessage(chat.id, oldLegacyFailedMsg.id);
  assert.equal(retryOldLegacy.batchReattached, false);
  assert.equal(batch2DevTask.status, "error");
  await retryOldLegacy._turnPromise;
  assert.equal(batch2DevTask.status, "error");

  // 4) Retrying Batch 2's OWN failed message DOES reattach Batch 2's task cleanly
  const batch2FailedMsg = [...mgr.getRawChat(chat.id).timeline].reverse().find(
    (m) => m.kind === "member" && m.level === "error" && m.meta?.retry?.batchId === batch2.id,
  );
  assert.ok(batch2FailedMsg);
  const retryBatch2 = await mgr.retryFailedMessage(chat.id, batch2FailedMsg.id);
  assert.equal(retryBatch2.batchReattached, true);
  assert.equal(batch2DevTask.status, "running");
  await retryBatch2._turnPromise;
  assert.equal(batch2DevTask.status, "done");

  releaseQaRound2();
  await waitFor(() => mgr.getRawChat(chat.id).activeDispatch?.status === "completed");
});

test("Regression #4: styles.css defines display:none for .gc-retry-btn[hidden] so hidden attribute is never overridden by inline-flex", () => {
  const cssPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src/ui/styles.css");
  const css = fs.readFileSync(cssPath, "utf8");
  assert.match(css, /\.gc-retry-btn\[hidden\][^{]*\{[^}]*display:\s*none/i);
});
