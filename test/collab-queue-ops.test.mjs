import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "collab-queue-ops-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function createAbortableControllableFactory(onTurn) {
  let seq = 0;
  return ({ role, memberId }) => {
    let alive = true;
    let currentReject = null;
    const convId = `conv_${memberId}_${++seq}`;
    return {
      get alive() {
        return alive;
      },
      conversationId: convId,
      sendTurn(prompt) {
        return new Promise((resolve, reject) => {
          currentReject = reject;
          Promise.resolve(
            onTurn({
              role,
              memberId,
              prompt,
              conversationId: convId,
              resolve: (val) => {
                currentReject = null;
                resolve(
                  typeof val === "string"
                    ? { conversation_id: convId, response: val, workLog: [] }
                    : { conversation_id: convId, workLog: [], ...val },
                );
              },
              reject: (err) => {
                currentReject = null;
                reject(err);
              },
            }),
          ).catch((err) => {
            currentReject = null;
            reject(err);
          });
        });
      },
      async abortTurn(reason) {
        alive = false;
        const rej = currentReject;
        currentReject = null;
        if (rej) {
          const err = new Error(reason || "aborted");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      close() {
        alive = false;
        const rej = currentReject;
        currentReject = null;
        if (rej) {
          const err = new Error("session closed");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      async closeAndWait() {
        this.close();
      },
    };
  };
}

test("pendingJobs exposes up to 12 items with stable qjob ids, 300-char snippets, metadata, and checkpoint recovery id preservation/backfill", async () => {
  const dir = makeTempDir("collab-qjobs-format-");
  const holds = [];

  const sessionFactory = createAbortableControllableFactory(({ prompt, resolve }) => {
    holds.push({ prompt, resolve });
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "队列格式化验证", initialRoles: ["dev"] });
    const dev = chat.members.find((m) => m.role === "dev");

    // Start one running job so subsequent jobs stay queued
    const pHead = mgr.sendOwnerMessage(chat.id, "@研发 HEAD_ACTIVE_JOB", { interrupt: false });
    await waitFor(() => holds.length === 1);

    const longBody = `${"超长需求说明".repeat(30)}\n\t带有换行与空格\n${"尾部内容".repeat(40)}`;
    const expectedSnippet = longBody.replace(/\s+/g, " ").trim().slice(0, 300);
    assert.equal(expectedSnippet.length, 300);

    const queuedPromises = [];
    // First queued job: long text (> 120 chars, <= 300 chars preserved) & isAutoHandoff=true
    queuedPromises.push(
      mgr._enqueueMemberTurn(chat.id, dev.id, {
        triggerPrompt: longBody,
        fromLabel: "主管理",
        isAutoHandoff: true,
        interrupt: false,
      }),
    );

    // Enqueue 13 more jobs (total 14 queued > 12 cap)
    for (let i = 2; i <= 14; i++) {
      queuedPromises.push(
        mgr._enqueueMemberTurn(chat.id, dev.id, {
          triggerPrompt: `QUEUED_ITEM_${i}`,
          fromLabel: "我",
          isAutoHandoff: false,
          interrupt: false,
        }),
      );
    }

    const snap1 = mgr.getChat(chat.id);
    const devRt1 = snap1.members.find((m) => m.id === dev.id).runtime;
    assert.equal(devRt1.pendingCount, 14);
    assert.equal(devRt1.pendingJobs.length, 12);

    const first = devRt1.pendingJobs[0];
    assert.match(first.id, /^qjob_\d+_\d+$/);
    assert.equal(first.index, 0);
    assert.equal(first.fromLabel, "主管理");
    assert.equal(first.snippet, expectedSnippet);
    assert.equal(first.snippet.length, 300);
    assert.ok(Number(first.queuedAt) > 0);
    assert.equal(first.isAutoHandoff, true);

    const seenIds = new Set(devRt1.pendingJobs.map((j) => j.id));
    assert.equal(seenIds.size, 12);
    for (let i = 0; i < 12; i++) {
      assert.equal(devRt1.pendingJobs[i].index, i);
      if (i > 0) {
        assert.equal(devRt1.pendingJobs[i].isAutoHandoff, false);
        assert.equal(devRt1.pendingJobs[i].snippet, `QUEUED_ITEM_${i + 1}`);
      }
    }

    // IDs are stable across repeated reads
    const snap2 = mgr.getChat(chat.id);
    const devRt2 = snap2.members.find((m) => m.id === dev.id).runtime;
    assert.deepEqual(
      devRt2.pendingJobs.map((j) => j.id),
      devRt1.pendingJobs.map((j) => j.id),
    );

    // Verify checkpoint persists job ids as well
    const rawChat = mgr.getRawChat(chat.id);
    assert.equal(rawChat.checkpoint?.queues?.[dev.id]?.[0]?.id, first.id);

    // Cleanly stop manager 1 to test checkpoint recovery with legacy (no-id) & existing-id items
    await mgr.stop();
    await Promise.allSettled([pHead, ...queuedPromises]);

    const chatFile = path.join(dir, "state", "chats", `${chat.id}.json`);
    const onDisk = JSON.parse(fs.readFileSync(chatFile, "utf8"));
    onDisk.checkpoint = {
      version: 1,
      status: "pending",
      reason: "test restart",
      interruptedAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      inFlight: {
        [dev.id]: {
          memberId: dev.id,
          memberLabel: dev.label,
          role: dev.role,
          triggerPrompt: "INFLIGHT_RECOVER",
          fromLabel: "我",
          startedAt: Date.now() - 5000,
          interruptedAt: Date.now() - 1000,
        },
      },
      queues: {
        [dev.id]: [
          {
            id: "qjob_persisted_keep_1",
            triggerPrompt: "RECOVER_KEEP_ID",
            fromLabel: "我",
            queuedAt: Date.now() - 2000,
          },
          {
            // Legacy checkpoint item without id -> should get generated qjob_ id
            triggerPrompt: "RECOVER_LEGACY_NO_ID",
            fromLabel: "主管理",
            isAutoHandoff: true,
            queuedAt: Date.now() - 1500,
          },
        ],
      },
      activeBatch: null,
      resumingMemberIds: [],
      lastRecovery: null,
    };
    fs.writeFileSync(chatFile, JSON.stringify(onDisk, null, 2));

    const recHolds = [];
    const mgr2 = new CollabChatManager({
      rootDir: dir,
      sessionFactory: createAbortableControllableFactory(({ prompt, resolve }) => {
        recHolds.push({ prompt, resolve });
      }),
      logger: { log() {}, warn() {}, error() {} },
    });

    try {
      const resumed = await mgr2.resumeChatRecovery(chat.id, { manual: true });
      assert.equal(resumed.ok, true);
      await waitFor(() => recHolds.length === 1);

      const recSnap = mgr2.getChat(chat.id);
      const recPending = recSnap.members.find((m) => m.id === dev.id).runtime.pendingJobs;
      assert.equal(recPending.length, 2);
      assert.equal(recPending[0].id, "qjob_persisted_keep_1");
      assert.equal(recPending[0].snippet, "RECOVER_KEEP_ID");
      assert.match(recPending[1].id, /^qjob_\d+_\d+$/);
      assert.equal(recPending[1].snippet, "RECOVER_LEGACY_NO_ID");
      assert.equal(recPending[1].isAutoHandoff, true);
    } finally {
      await mgr2.stop();
    }
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("removeQueuedJob, promoteQueuedJob, and runQueuedJobNow operate accurately by jobId and index fallback, including batch settling and idle drain", async () => {
  const dir = makeTempDir("collab-qjobs-ops-");
  const executed = [];
  const activeTurns = [];
  const abortReasons = [];

  const sessionFactory = ({ role, memberId }) => {
    let alive = true;
    let currentReject = null;
    const convId = `conv_${memberId}`;
    return {
      get alive() {
        return alive;
      },
      conversationId: convId,
      sendTurn(prompt) {
        executed.push({ memberId, prompt });
        return new Promise((resolve, reject) => {
          currentReject = reject;
          activeTurns.push({
            memberId,
            prompt,
            finish: (text = "已完成") => {
              currentReject = null;
              resolve({ conversation_id: convId, response: text, workLog: [] });
            },
          });
        });
      },
      async abortTurn(reason) {
        abortReasons.push(reason);
        alive = false;
        const rej = currentReject;
        currentReject = null;
        if (rej) {
          const err = new Error(reason || "aborted");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      close() {
        alive = false;
        const rej = currentReject;
        currentReject = null;
        if (rej) {
          const err = new Error("session closed");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      async closeAndWait() {
        this.close();
      },
    };
  };

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    const chat = mgr.createChat({ title: "单条队列操作验证", initialRoles: ["dev"] });
    const dev = chat.members.find((m) => m.role === "dev");

    // 1. Start running head turn
    const pHead = mgr._enqueueMemberTurn(chat.id, dev.id, { triggerPrompt: "ACTIVE_HEAD_1" });
    await waitFor(() => activeTurns.length === 1);

    // Queue Q1, Q2, Q3, Q4 (Q2 attached to an active batch task)
    const fakeBatchId = "batch_test_1";
    const rawChat = mgr.getRawChat(chat.id);
    const batchObj = {
      id: fakeBatchId,
      title: "测试批次",
      reason: "验证移除结算",
      status: "running",
      createdBy: "主管理",
      createdAt: Date.now(),
      completedAt: 0,
      notifyOnAllDone: false,
      tasks: [
        {
          taskId: "task_q2",
          memberId: dev.id,
          memberLabel: dev.label,
          role: dev.role,
          taskSummary: "Q2_BATCH_TASK",
          status: "running",
          startedAt: Date.now(),
          finishedAt: 0,
          resultSnippet: "",
        },
      ],
    };
    rawChat.activeDispatch = batchObj;
    mgr._activeBatches.set(fakeBatchId, { chatId: chat.id, batch: batchObj });

    const pQ1 = mgr._enqueueMemberTurn(chat.id, dev.id, { triggerPrompt: "QUEUED_Q1", fromLabel: "我" });
    const pQ2 = mgr._enqueueMemberTurn(chat.id, dev.id, {
      triggerPrompt: "QUEUED_Q2_BATCH",
      fromLabel: "主管理",
      isAutoHandoff: true,
      batchId: fakeBatchId,
      batchTaskId: "task_q2",
    });
    const pQ3 = mgr._enqueueMemberTurn(chat.id, dev.id, { triggerPrompt: "QUEUED_Q3", fromLabel: "我" });
    const pQ4 = mgr._enqueueMemberTurn(chat.id, dev.id, { triggerPrompt: "QUEUED_Q4", fromLabel: "我" });

    let pending = mgr.getChat(chat.id).members.find((m) => m.id === dev.id).runtime.pendingJobs;
    assert.deepEqual(
      pending.map((j) => j.snippet),
      ["QUEUED_Q1", "QUEUED_Q2_BATCH", "QUEUED_Q3", "QUEUED_Q4"],
    );
    const q1Id = pending[0].id;
    const q2Id = pending[1].id;
    const q3Id = pending[2].id;
    const q4Id = pending[3].id;

    // 2. removeQueuedJob by exact jobId settles batch task, resolves job promise, appends system tip
    const rmRes = mgr.removeQueuedJob(chat.id, dev.id, { jobId: q2Id });
    assert.equal(rmRes.removed, true);
    assert.equal(rmRes.pendingCount, 3);
    assert.equal(rmRes.removedJob.id, q2Id);
    assert.equal(rmRes.removedJob.snippet, "QUEUED_Q2_BATCH");
    assert.equal(rmRes.removedJob.isAutoHandoff, true);
    const q2Result = await pQ2;
    assert.deepEqual(q2Result, { aborted: true, cleared: true });
    assert.equal(batchObj.tasks[0].status, "aborted");
    assert.equal(batchObj.tasks[0].resultSnippet, "排队任务已取消");
    assert.ok(rmRes.chat.timeline.some((e) => e.kind === "system" && e.text.includes("QUEUED_Q2_BATCH")));
    assert.deepEqual(
      rmRes.chat.members.find((m) => m.id === dev.id).runtime.pendingJobs.map((j) => j.id),
      [q1Id, q3Id, q4Id],
    );

    // 3. promoteQueuedJob by jobId moves Q3 to index 0 without interrupting ACTIVE_HEAD_1
    const promRes = mgr.promoteQueuedJob(chat.id, dev.id, { jobId: q3Id });
    assert.equal(promRes.promoted, true);
    assert.equal(promRes.pendingCount, 3);
    assert.equal(abortReasons.length, 0);
    assert.equal(promRes.chat.members.find((m) => m.id === dev.id).runtime.busy, true);
    assert.deepEqual(
      promRes.chat.members.find((m) => m.id === dev.id).runtime.pendingJobs.map((j) => j.id),
      [q3Id, q1Id, q4Id],
    );
    // Checkpoint queue order synced too
    assert.deepEqual(
      mgr.getRawChat(chat.id).checkpoint.queues[dev.id].map((j) => j.id),
      [q3Id, q1Id, q4Id],
    );

    // Promote by valid index when jobId is omitted (index 2 = Q4 -> head)
    const promByIndex = mgr.promoteQueuedJob(chat.id, dev.id, { index: 2 });
    assert.equal(promByIndex.promoted, true);
    assert.deepEqual(
      promByIndex.chat.members.find((m) => m.id === dev.id).runtime.pendingJobs.map((j) => j.id),
      [q4Id, q3Id, q1Id],
    );

    // Concurrent safety: passing a stale/non-existent jobId WITH valid index: 0 MUST throw 404 and NEVER touch index 0
    assert.throws(
      () => mgr.removeQueuedJob(chat.id, dev.id, { jobId: q2Id, index: 0 }),
      (err) => err?.statusCode === 404 && /未找到指定排队任务/.test(err?.message || ""),
    );
    assert.throws(
      () => mgr.promoteQueuedJob(chat.id, dev.id, { jobId: q2Id, index: 0 }),
      (err) => err?.statusCode === 404 && /未找到指定排队任务/.test(err?.message || ""),
    );
    await assert.rejects(
      () => mgr.runQueuedJobNow(chat.id, dev.id, { jobId: q2Id, index: 0 }),
      (err) => err?.statusCode === 404 && /未找到指定排队任务/.test(err?.message || ""),
    );
    assert.equal(abortReasons.length, 0);
    assert.deepEqual(
      mgr.getChat(chat.id).members.find((m) => m.id === dev.id).runtime.pendingJobs.map((j) => j.id),
      [q4Id, q3Id, q1Id],
    );

    // 4. runQueuedJobNow on busy member: promotes Q1 (at index 2) to head, aborts ACTIVE_HEAD_1, immediately runs Q1
    const runRes = await mgr.runQueuedJobNow(chat.id, dev.id, { jobId: q1Id });
    assert.equal(runRes.started, true);
    assert.equal(abortReasons.length, 1);
    assert.match(abortReasons[0], /人工插队：立即执行指定排队消息/);

    await waitFor(() => activeTurns.length === 2);
    assert.match(activeTurns[1].prompt, /QUEUED_Q1/);
    const afterRunSnap = mgr.getChat(chat.id);
    const devAfterRun = afterRunSnap.members.find((m) => m.id === dev.id);
    assert.equal(devAfterRun.runtime.busy, true);
    assert.equal(devAfterRun.runtime.pendingCount, 2);
    assert.deepEqual(
      devAfterRun.runtime.pendingJobs.map((j) => j.id),
      [q4Id, q3Id],
    );
    // Checkpoint inFlight should retain Q1 (not wiped by abortMemberTurn)
    assert.match(mgr.getRawChat(chat.id).checkpoint?.inFlight?.[dev.id]?.triggerPrompt || "", /QUEUED_Q1/);

    // Finish Q1, Q4, Q3 in exact promoted order
    activeTurns[1].finish("Q1_DONE");
    await waitFor(() => activeTurns.length === 3);
    assert.match(activeTurns[2].prompt, /QUEUED_Q4/);
    activeTurns[2].finish("Q4_DONE");
    await waitFor(() => activeTurns.length === 4);
    assert.match(activeTurns[3].prompt, /QUEUED_Q3/);
    activeTurns[3].finish("Q3_DONE");
    await Promise.allSettled([pHead, pQ1, pQ3, pQ4]);
    await waitFor(() => mgr.getChat(chat.id).members.find((m) => m.id === dev.id).runtime.busy === false);

    // 5. runQueuedJobNow on idle member with deferred queued jobs drains promoted item immediately
    const pIdle1 = mgr._enqueueMemberTurn(chat.id, dev.id, { triggerPrompt: "IDLE_D1", deferDrain: true });
    const pIdle2 = mgr._enqueueMemberTurn(chat.id, dev.id, { triggerPrompt: "IDLE_D2", deferDrain: true });
    const idlePending = mgr.getChat(chat.id).members.find((m) => m.id === dev.id).runtime.pendingJobs;
    assert.equal(idlePending.length, 2);

    const idleRun = await mgr.runQueuedJobNow(chat.id, dev.id, { jobId: idlePending[1].id });
    assert.equal(idleRun.started, true);
    assert.equal(idleRun.pendingCount, 1);
    await waitFor(() => activeTurns.length === 5);
    assert.match(activeTurns[4].prompt, /IDLE_D2/);
    activeTurns[4].finish("IDLE_D2_DONE");
    await waitFor(() => activeTurns.length === 6);
    assert.match(activeTurns[5].prompt, /IDLE_D1/);
    activeTurns[5].finish("IDLE_D1_DONE");
    await Promise.allSettled([pIdle1, pIdle2]);
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/chats/:chatId/members/:memberId/queue-action handles remove/promote/run_now/clear and 400/404 validation errors", async () => {
  const dir = makeTempDir("collab-qjobs-http-");
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ allowAllSessions: true }, null, 2));

  const turns = [];
  const sessionFactory = createAbortableControllableFactory(({ memberId, prompt, resolve }) => {
    turns.push({ memberId, prompt, resolve });
  });

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    chatSessionFactory: sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    await admin.start();
    const port = admin.server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // Create chat with dev member
    const createResp = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "HTTP队列接口单测", defaultCwd: dir, initialRoles: ["dev"] }),
    });
    assert.equal(createResp.status, 201);
    const createData = await createResp.json();
    const chatId = createData.chat.id;
    const dev = createData.chat.members.find((m) => m.role === "dev");
    const endpoint = `${base}/api/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(dev.id)}/queue-action`;

    const postAction = async (payload, url = endpoint) => {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      return { status: resp.status, data: await resp.json() };
    };

    // Validation errors when queue is empty or params are invalid
    const badAction = await postAction({ action: "invalid_op" });
    assert.equal(badAction.status, 400);
    assert.equal(badAction.data.ok, false);

    const missingAction = await postAction({});
    assert.equal(missingAction.status, 400);
    assert.equal(missingAction.data.ok, false);

    const missingTarget = await postAction({ action: "remove" });
    assert.equal(missingTarget.status, 400);
    assert.equal(missingTarget.data.ok, false);

    const negIndex = await postAction({ action: "promote", index: -1 });
    assert.equal(negIndex.status, 400);
    assert.equal(negIndex.data.ok, false);

    const boolIndex = await postAction({ action: "promote", index: false });
    assert.equal(boolIndex.status, 400);
    assert.equal(boolIndex.data.ok, false);

    const emptyQueue = await postAction({ action: "remove", index: 0 });
    assert.equal(emptyQueue.status, 404);
    assert.equal(emptyQueue.data.ok, false);

    const badChat = await postAction(
      { action: "clear" },
      `${base}/api/chats/nonexistent_chat/members/${encodeURIComponent(dev.id)}/queue-action`,
    );
    assert.equal(badChat.status, 404);

    const badMember = await postAction(
      { action: "remove", index: 0 },
      `${base}/api/chats/${encodeURIComponent(chatId)}/members/nonexistent_member/queue-action`,
    );
    assert.equal(badMember.status, 404);

    // Enqueue 1 active + 4 queued messages via owner message API (async: true so HTTP returns immediately)
    await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "@研发 HTTP_ACTIVE_0", interrupt: false, async: true }),
    });
    await waitFor(() => turns.length === 1);

    for (const tag of ["HTTP_Q1", "HTTP_Q2", "HTTP_Q3", "HTTP_Q4"]) {
      await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `@研发 ${tag}`, interrupt: false, async: true }),
      });
    }

    const chatRes = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}`).then((r) => r.json());
    const pending = chatRes.chat.members.find((m) => m.id === dev.id).runtime.pendingJobs;
    assert.equal(pending.length, 4);
    const [j1, j2, j3, j4] = pending;

    // 404 on unknown jobId without index
    const unknownId = await postAction({ action: "remove", jobId: "qjob_does_not_exist" });
    assert.equal(unknownId.status, 404);
    assert.equal(unknownId.data.ok, false);

    // 404 on stale jobId EVEN WHEN valid index: 0 is also provided (must not delete/alter item 0)
    const staleWithIndex = await postAction({ action: "remove", jobId: "qjob_stale_already_dequeued", index: 0 });
    assert.equal(staleWithIndex.status, 404);
    assert.equal(staleWithIndex.data.ok, false);
    const afterStaleRes = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}`).then((r) => r.json());
    assert.deepEqual(
      afterStaleRes.chat.members.find((m) => m.id === dev.id).runtime.pendingJobs.map((j) => j.id),
      [j1.id, j2.id, j3.id, j4.id],
    );

    // 404 on out-of-range index
    const oobIndex = await postAction({ action: "promote", index: 9 });
    assert.equal(oobIndex.status, 404);
    assert.equal(oobIndex.data.ok, false);

    // 1. promote j3 via HTTP
    const prom = await postAction({ action: "promote", jobId: j3.id });
    assert.equal(prom.status, 200);
    assert.equal(prom.data.ok, true);
    assert.equal(prom.data.promoted, true);
    assert.equal(prom.data.pendingCount, 4);
    assert.deepEqual(
      prom.data.chat.members.find((m) => m.id === dev.id).runtime.pendingJobs.map((j) => j.id),
      [j3.id, j1.id, j2.id, j4.id],
    );

    // 2. remove j2 via HTTP
    const rem = await postAction({ action: "remove", jobId: j2.id });
    assert.equal(rem.status, 200);
    assert.equal(rem.data.ok, true);
    assert.equal(rem.data.removed, true);
    assert.equal(rem.data.removedJob.id, j2.id);
    assert.equal(rem.data.pendingCount, 3);
    assert.deepEqual(
      rem.data.chat.members.find((m) => m.id === dev.id).runtime.pendingJobs.map((j) => j.id),
      [j3.id, j1.id, j4.id],
    );

    // 3. run_now j4 via HTTP (interrupts HTTP_ACTIVE_0 and starts j4 immediately)
    const runNow = await postAction({ action: "run_now", jobId: j4.id });
    assert.equal(runNow.status, 200);
    assert.equal(runNow.data.ok, true);
    assert.equal(runNow.data.started, true);
    await waitFor(() => turns.length === 2);
    assert.match(turns[1].prompt, /HTTP_Q4/);
    assert.equal(runNow.data.pendingCount, 2);

    // 4. clear remaining queue [j3, j1] via HTTP
    const clr = await postAction({ action: "clear" });
    assert.equal(clr.status, 200);
    assert.equal(clr.data.ok, true);
    assert.equal(clr.data.clearedCount, 2);
    assert.equal(clr.data.chat.members.find((m) => m.id === dev.id).runtime.pendingCount, 0);

    turns[1].resolve("HTTP_Q4_DONE");
    await waitFor(async () => {
      const latest = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}`).then((r) => r.json());
      return latest.chat.members.find((m) => m.id === dev.id).runtime.busy === false;
    });
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
