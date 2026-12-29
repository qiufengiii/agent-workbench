import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { AgyStreamSession } from "../src/agy-pool.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function makeTempDir(prefix = "zombie-drain-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function createFakeChild({ autoCloseOnKill = true } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.stdin = {
    destroyed: false,
    writable: true,
    written: [],
    write(chunk, cb) {
      this.written.push(String(chunk));
      cb?.(null);
      return true;
    },
    end() {
      this.destroyed = true;
      this.writable = false;
    },
  };
  child.kill = () => {
    if (autoCloseOnKill && child.exitCode === null) {
      child.exitCode = 143;
      queueMicrotask(() => child.emit("close", 143));
    }
    return true;
  };
  return child;
}

test("AgyStreamSession keeps hasPendingTurn=true during slow readyPromise cold start and rejects abortTurn with TURN_ABORTED", async (t) => {
  const dir = makeTempDir("agy-cold-start-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeChild = createFakeChild({ autoCloseOnKill: true });
  const session = new AgyStreamSession({
    agyBin: "agy",
    args: [],
    cwd: dir,
    initTimeoutMs: 10_000,
    spawnFn: () => fakeChild,
  });

  // Cold-start: init event has NOT arrived yet, readyPromise is still pending
  assert.equal(session.ready, false);
  assert.equal(session.hasPendingTurn, false);

  const turnPromise = session.sendTurn("COLD_START_PROMPT", 5000);
  // Immediately true BEFORE readyPromise settles
  assert.equal(session.hasPendingTurn, true);

  // Re-entrant sendTurn during cold start must reject without clearing _startingTurn
  await assert.rejects(() => session.sendTurn("REENTRANT"), /already has an in-flight turn/);
  assert.equal(session.hasPendingTurn, true);

  // Watchdog must NOT falsely kill a member whose session is alive & hasPendingTurn=true during cold start
  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "冷启动防误杀", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");
  const key = mgr._runtimeKey(chat.id, dev.id);
  const rt = mgr._getRuntime(chat.id, dev.id);
  rt.busy = true;
  rt.inTurn = true;
  rt.preparingTurn = false;
  rt.startedAt = Date.now() - 60_000;
  rt.lastProgressAt = rt.startedAt;
  mgr._draining.add(key);
  mgr._sessions.set(key, session);

  const recovered = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(recovered.length, 0, "watchdog must not kill session waiting in sendTurn cold start");
  assert.equal(rt.busy, true);

  // abortTurn called while still awaiting readyPromise must throw TURN_ABORTED (not plain session closed)
  await session.abortTurn("看门狗冷启动中止");
  await assert.rejects(
    () => turnPromise,
    (err) => {
      assert.equal(err.aborted, true);
      assert.equal(err.code, "TURN_ABORTED");
      assert.equal(err.message, "看门狗冷启动中止");
      return true;
    },
  );
  assert.equal(session.hasPendingTurn, false);
  mgr._draining.delete(key);
  mgr._sessions.delete(key);

  // Race: init event resolves AFTER abortTurn recorded _startingAbort -> still rejects with TURN_ABORTED
  const raceChild = createFakeChild({ autoCloseOnKill: false });
  const raceSession = new AgyStreamSession({
    agyBin: "agy",
    args: [],
    cwd: dir,
    initTimeoutMs: 10_000,
    spawnFn: () => raceChild,
  });
  const raceTurn = raceSession.sendTurn("RACE_PROMPT", 5000);
  const abortDone = raceSession.abortTurn("race abort");
  // Emit init immediately after abortTurn sets _startingAbort
  raceChild.stdout.emit("data", Buffer.from(JSON.stringify({ event: "init", conversation_id: "conv_race" }) + "\n"));
  raceChild.exitCode = 0;
  raceChild.emit("close", 0);
  await abortDone;
  await assert.rejects(
    () => raceTurn,
    (err) => err.aborted === true && err.code === "TURN_ABORTED" && err.message === "race abort",
  );
  assert.equal(raceSession.hasPendingTurn, false);
});

test("preparingTurn protects session acquire and prompt compile window from false hasPendingTurn=false sweep", async (t) => {
  const dir = makeTempDir("zombie-preparing-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let resolveAcquire;
  const acquireGate = new Promise((r) => {
    resolveAcquire = r;
  });
  let sawPreparingFalseInSendTurn = null;
  let capturedKey = "";
  let capturedMgr = null;

  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ memberId }) => ({
      alive: true,
      hasPendingTurn: false,
      conversationId: `conv_${memberId}`,
      async sendTurn() {
        const rt = capturedMgr._runtimes.get(capturedKey);
        sawPreparingFalseInSendTurn = rt?.preparingTurn;
        return { conversation_id: `conv_${memberId}`, response: "PREP_OK", workLog: [] };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
  });
  capturedMgr = mgr;
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "启动编译期保护", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");
  capturedKey = mgr._runtimeKey(chat.id, dev.id);

  // Put an alive idle session with hasPendingTurn=false in _sessions while _acquireMemberSession hangs
  mgr._sessions.set(capturedKey, {
    alive: true,
    hasPendingTurn: false,
    conversationId: "conv_old_idle",
    async sendTurn() {
      const rt = mgr._runtimes.get(capturedKey);
      sawPreparingFalseInSendTurn = rt?.preparingTurn;
      return { conversation_id: "conv_old_idle", response: "PREP_OK", workLog: [] };
    },
    async abortTurn() {},
    close() {},
    async closeAndWait() {},
  });

  const origAcquire = mgr._acquireMemberSession.bind(mgr);
  mgr._acquireMemberSession = async (...args) => {
    await acquireGate;
    return origAcquire(...args);
  };

  const turnPromise = mgr.sendOwnerMessage(chat.id, `@${dev.label} TEST_PREPARE`);
  await waitFor(() => mgr._runtimes.get(capturedKey)?.preparingTurn === true);

  const recovered = mgr.sweepZombieBusyMembers({ now: Date.now() + 60_000, zombieGraceMs: 0 });
  assert.equal(recovered.length, 0, "watchdog must not kill member while preparingTurn=true");

  resolveAcquire();
  await turnPromise;
  assert.equal(sawPreparingFalseInSendTurn, false, "preparingTurn must be cleared before entering sendTurn");
});

test("zombie recovery prevents resumeFallback ghost retry, releases _draining cleanly, avoids duplicate Case 5 warning during unwind, and runs next message immediately", async (t) => {
  const dir = makeTempDir("zombie-no-ghost-retry-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let devSendTurnCalls = 0;
  let modSendTurnCalls = 0;
  let abortTurnCalled = false;
  let closedCalled = false;
  let rejectTurn = null;
  let secondTurnStarted = false;

  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 50, verifyMaxAttempts: 2 },
    logger: makeSilentLogger(),
    sessionFactory: ({ memberId, role }) => {
      const sess = {
        alive: true,
        hasPendingTurn: false,
        turnCount: 0,
        conversationId: `conv_${memberId}_new`,
        sendTurn(prompt) {
          if (role !== "dev") {
            modSendTurnCalls += 1;
            return Promise.resolve({
              conversation_id: `conv_${memberId}_mod`,
              response: "MOD_ACK",
              workLog: [],
            });
          }
          devSendTurnCalls += 1;
          if (devSendTurnCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectTurn = reject;
            });
          }
          secondTurnStarted = true;
          return Promise.resolve({
            conversation_id: "conv_old_keep_me",
            response: `SECOND_OK:${prompt.includes("NEW_MESSAGE_AFTER_ZOMBIE") ? "HIT" : "MISS"}`,
            workLog: [],
          });
        },
        async abortTurn() {
          abortTurnCalled = true;
          sess.alive = false;
          // Deliberately reject with a PLAIN non-aborted error to prove zombieRecoveredTurnSeq
          // (not err.aborted) blocks resumeFallback & verifyAttempts ghost retries!
          if (rejectTurn) {
            const rej = rejectTurn;
            rejectTurn = null;
            rej(new Error("agy exited unexpectedly (code=143)"));
          }
        },
        close() {
          closedCalled = true;
          sess.alive = false;
        },
        async closeAndWait() {
          this.close();
        },
      };
      return sess;
    },
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "防幽灵复活测试", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");
  const rawDev = mgr.getRawChat(chat.id).members.find((m) => m.id === dev.id);
  // Existing conversationId means a plain error on turn 1 WOULD normally trigger resumeFallback!
  rawDev.conversationId = "conv_old_keep_me";
  const key = mgr._runtimeKey(chat.id, dev.id);

  const p1 = mgr._enqueueMemberTurn(chat.id, dev.id, {
    triggerPrompt: "ZOMBIE_TURN_1",
    originalTriggerPrompt: "ZOMBIE_TURN_1",
    fromLabel: "我",
  });
  await waitFor(() => devSendTurnCalls === 1 && typeof rejectTurn === "function");

  const rt = mgr._getRuntime(chat.id, dev.id);
  rt.preparingTurn = false;
  rt.lastProgressAt = Date.now() - 20_000;
  const activeSession = mgr._sessions.get(key);
  activeSession.hasPendingTurn = false;

  const recovered = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 50 });
  assert.equal(recovered.length, 1);
  assert.equal(abortTurnCalled, true);
  assert.equal(closedCalled, true);

  // Immediately enqueue a brand-new message BEFORE turn 1's catch microtask finishes unwinding
  const p2 = mgr.sendOwnerMessage(chat.id, `@${dev.label} NEW_MESSAGE_AFTER_ZOMBIE`);
  const [res1] = await Promise.all([p1, p2]);
  assert.deepEqual(res1, { aborted: true, zombieRecovered: true });

  assert.equal(secondTurnStarted, true);
  assert.equal(devSendTurnCalls, 2, "must not perform resumeFallback or verifyAttempts ghost retry");
  assert.equal(modSendTurnCalls, 1, "moderator should be notified once for the zombie recovery");
  assert.equal(mgr._draining.has(key), false, "_draining must be cleanly released");
  assert.equal(rawDev.conversationId, "conv_old_keep_me", "zombie recovery must not clear conversationId via resumeFallback");

  const finalChat = mgr.getChat(chat.id);
  const zombieEvents = finalChat.timeline.filter((e) => e.meta?.eventType === "zombie_busy_recovered");
  assert.equal(zombieEvents.length, 1, "unwind race must not trigger a second Case 5 warning bubble");
  assert.equal(
    finalChat.timeline.some((e) => e.meta?.eventType === "collab_recovery_resume_fallback"),
    false,
    "zombie-recovered turn must not enter resumeFallback",
  );
  assert.equal(
    finalChat.timeline.some((e) => e.kind === "member" && e.level === "error"),
    false,
    "zombie-recovered turn must not append duplicate error bubble",
  );
  assert.ok(finalChat.timeline.some((e) => e.kind === "member" && String(e.text || "").includes("SECOND_OK:HIT")));
});

test("normal resumeFallback retry keeps rt.busy=true, rt.inTurn=true, member.status=running, and emits chat_meta_delta", async (t) => {
  const dir = makeTempDir("resume-fallback-state-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let callCount = 0;
  let retryObserved = null;
  let mgr = null;
  const metaDeltas = [];

  mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ memberId }) => ({
      alive: true,
      hasPendingTurn: true,
      turnCount: 0,
      conversationId: `conv_${memberId}_${callCount + 1}`,
      async sendTurn() {
        callCount += 1;
        if (callCount === 1) {
          throw new Error("corrupted resume session");
        }
        const chatObj = mgr.state.chats[0];
        const devMember = chatObj.members.find((m) => m.role === "dev");
        const rt = mgr._runtimes.get(mgr._runtimeKey(chatObj.id, devMember.id));
        retryObserved = {
          busy: rt?.busy,
          inTurn: rt?.inTurn,
          status: devMember?.status,
          startedAt: rt?.startedAt,
        };
        return { conversation_id: `conv_${memberId}_clean`, response: "FALLBACK_OK", workLog: [] };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
  });
  mgr.onEvent((evt) => {
    if (evt?.type === "chat_meta_delta") metaDeltas.push(evt);
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "resumeFallback 运行态不变量", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");
  mgr.getRawChat(chat.id).members.find((m) => m.id === dev.id).conversationId = "conv_broken_resume";

  await mgr.sendOwnerMessage(chat.id, `@${dev.label} RUN_WITH_FALLBACK`);

  assert.equal(callCount, 2);
  assert.equal(retryObserved?.busy, true);
  assert.equal(retryObserved?.inTurn, true);
  assert.equal(retryObserved?.status, "running");
  assert.ok(retryObserved?.startedAt > 0);

  const fallbackIdx = mgr
    .getChat(chat.id)
    .timeline.findIndex((e) => e.meta?.eventType === "collab_recovery_resume_fallback");
  assert.ok(fallbackIdx >= 0, "should trigger normal resumeFallback");
  assert.ok(
    metaDeltas.some((ev) =>
      ev.chatId === chat.id &&
      ev.patch?.members?.some((m) => m.id === dev.id && m.status === "running" && m.runtime?.busy === true),
    ),
    "resumeFallback must emit chat_meta_delta restoring busy=true and status=running",
  );
});

test("orphaned _draining lock self-heals via sweep, sendOwnerMessage, runQueuedJobNow, and retryFailedMessage without disrupting finalizingTurn", async (t) => {
  const dir = makeTempDir("orphan-drain-heal-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const executed = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 100, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ memberId }) => ({
      alive: true,
      hasPendingTurn: true,
      conversationId: `conv_${memberId}`,
      async sendTurn(prompt) {
        const tail = prompt.includes("=== ") ? prompt.slice(prompt.lastIndexOf("=== ")) : prompt;
        const match = tail.match(/JOB_[A-Z0-9_]+/);
        if (match) executed.push(match[0]);
        return { conversation_id: `conv_${memberId}`, response: `DONE_${match ? match[0] : "UNKNOWN"}`, workLog: [] };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "孤立排空锁自愈", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");
  const rawChat = mgr.getRawChat(chat.id);
  const rawDev = rawChat.members.find((m) => m.id === dev.id);
  const key = mgr._runtimeKey(chat.id, dev.id);

  const seedOrphanState = (jobPrompts) => {
    const rt = mgr._getRuntime(chat.id, dev.id);
    rt.busy = false;
    rt.inTurn = false;
    rt.compacting = false;
    rt.finalizingTurn = false;
    rt.zombieRecoveredAt = 0;
    rt.lastProgressAt = Date.now() - 20_000;
    rawDev.status = "error";
    mgr._draining.add(key);
    let aborted = false;
    let closed = false;
    const ctrl = new AbortController();
    mgr._providerAborts.set(key, ctrl);
    mgr._sessions.set(key, {
      alive: true,
      hasPendingTurn: false,
      abortTurn() {
        aborted = true;
      },
      close() {
        closed = true;
      },
      async closeAndWait() {},
    });
    const jobs = jobPrompts.map((p, idx) => ({
      id: `qjob_orphan_${Date.now()}_${idx}_${p}`,
      triggerPrompt: p,
      originalTriggerPrompt: p,
      fromLabel: "我",
      delivery: "queue",
      queuedAt: Date.now() - 1000,
      snippet: p,
      resolve() {},
      reject() {},
    }));
    mgr._queues.set(key, jobs);
    return { ctrl, wasAborted: () => aborted, wasClosed: () => closed, jobs };
  };

  // A. sweepZombieBusyMembers heals orphaned _draining lock & drains queued job
  const caseA = seedOrphanState(["JOB_SWEEP_A"]);
  const recA = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 100 });
  assert.equal(recA.length, 1);
  assert.match(recA[0].reason, /排空锁/);
  assert.equal(caseA.ctrl.signal.aborted, true);
  assert.equal(caseA.wasAborted(), true);
  assert.equal(caseA.wasClosed(), true);
  await waitFor(() => executed.includes("JOB_SWEEP_A") && !mgr._draining.has(key));

  // B. sendOwnerMessage heals orphaned lock and executes queued + new in FIFO order
  seedOrphanState(["JOB_SEND_OLD"]);
  await mgr.sendOwnerMessage(chat.id, `@${dev.label} JOB_SEND_NEW`);
  await waitFor(() => executed.includes("JOB_SEND_OLD") && executed.includes("JOB_SEND_NEW") && !mgr._draining.has(key));
  assert.ok(executed.indexOf("JOB_SEND_OLD") < executed.indexOf("JOB_SEND_NEW"));

  // C. runQueuedJobNow heals orphaned lock, promotes chosen job, and executes it without self-aborting
  const caseC = seedOrphanState(["JOB_NOW_FIRST", "JOB_NOW_PICKED"]);
  const resNow = await mgr.runQueuedJobNow(chat.id, dev.id, { jobId: caseC.jobs[1].id });
  assert.equal(resNow.started, true);
  await waitFor(() => executed.includes("JOB_NOW_PICKED") && executed.includes("JOB_NOW_FIRST") && !mgr._draining.has(key));
  assert.ok(
    executed.indexOf("JOB_NOW_PICKED") < executed.indexOf("JOB_NOW_FIRST"),
    "runQueuedJobNow must run promoted job first instead of self-aborting it",
  );

  // D. finalizingTurn protects an active post-turn action window from false Case 5 sweep
  const rtD = mgr._getRuntime(chat.id, dev.id);
  rtD.busy = false;
  rtD.inTurn = false;
  rtD.compacting = false;
  rtD.finalizingTurn = true;
  rtD.lastProgressAt = 0;
  mgr._draining.add(key);
  const recD = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(recD.length, 0, "finalizingTurn must not be misclassified as orphaned _draining lock");
  rtD.finalizingTurn = false;
  mgr._draining.delete(key);

  // E. retryFailedMessage heals orphaned lock instead of throwing 409
  const failEntry = mgr._appendTimeline(rawChat, {
    kind: "member",
    sender: { memberId: dev.id, role: dev.role, label: dev.label, roleTag: dev.roleTag },
    text: "previous failure",
    level: "error",
    meta: { retry: { triggerText: "JOB_RETRY_HEAL", senderLabel: "我" } },
  });
  seedOrphanState([]);
  await mgr.retryFailedMessage(chat.id, failEntry.id);
  await waitFor(() => executed.includes("JOB_RETRY_HEAL") && !mgr._draining.has(key));
});

test("queued-messages-tray renders run_now button for non-running queue items and hides it only for steer items", () => {
  const trayJs = fs.readFileSync(path.join(ROOT, "src/ui/modules/queued-messages-tray.js"), "utf8");
  const sandbox = {
    window: {},
    globalThis: null,
    Map,
    Set,
    WeakMap,
    Number,
    String,
    Array,
    Boolean,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(trayJs, sandbox);
  const tray = sandbox.window.WorkbenchQueuedMessagesTray;

  const idleQueuedData = tray.collectMainTrayJobs({
    id: "chat_1",
    members: [
      {
        id: "mod_1",
        role: "moderator",
        label: "主管理",
        runtime: {
          busy: false,
          inTurn: false,
          pendingCount: 2,
          pendingJobs: [
            { id: "j1", index: 0, delivery: "queue", fromLabel: "我", snippet: "卡住的排队消息", pendingOwnerMessage: true },
            { id: "j2", index: 1, delivery: "steer", fromLabel: "我", snippet: "打断消息", pendingOwnerMessage: true },
          ],
        },
      },
    ],
  });
  const idleHtml = tray.renderTrayHtml(idleQueuedData, { scope: "main" });
  assert.match(idleHtml, /data-cqt-job-id="j1"[\s\S]*?data-cqt-action="run_now" title="立即开始执行该条排队消息">立即执行<\/button>/);
  const j2Block = idleHtml.slice(idleHtml.indexOf('data-cqt-job-id="j2"'));
  assert.doesNotMatch(j2Block, /data-cqt-action="run_now"/);

  const runningData = tray.collectMainTrayJobs({
    id: "chat_1",
    members: [
      {
        id: "mod_1",
        role: "moderator",
        label: "主管理",
        runtime: {
          busy: true,
          inTurn: true,
          pendingCount: 1,
          pendingJobs: [
            { id: "j3", index: 0, delivery: "queue", fromLabel: "我", snippet: "运行中排队消息", pendingOwnerMessage: true },
          ],
        },
      },
    ],
  });
  const runningHtml = tray.renderTrayHtml(runningData, { scope: "main" });
  assert.match(runningHtml, /data-cqt-action="run_now" title="打断当前轮次并立即执行">立即执行<\/button>/);
});

test("drain token ownership protects active new drain loop from late old loop exit", async (t) => {
  const dir = makeTempDir("drain-token-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const turns = [];
  const finishNotices = [];
  const releaseNotices = [];
  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0, verifyMaxAttempts: 0 },
    browserWatcher: {
      listWatches: () => [],
      notifyMemberTurnFinished: (cid, mid) => finishNotices.push(`${cid}:${mid}`),
    },
    lockedUseManager: {
      releaseLeasesByOwner: async (info) => {
        releaseNotices.push(info);
      },
    },
    logger: makeSilentLogger(),
    sessionFactory: ({ memberId }) => ({
      alive: true,
      hasPendingTurn: true,
      conversationId: `conv_${memberId}`,
      sendTurn(prompt) {
        return new Promise((resolve, reject) => {
          turns.push({ prompt, resolve, reject });
        });
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "排空锁令牌归属保护", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");
  const key = mgr._runtimeKey(chat.id, dev.id);

  // Start loop L1 holding token1
  const p1 = mgr._enqueueMemberTurn(chat.id, dev.id, {
    triggerPrompt: "OLD_STUCK_L1",
    originalTriggerPrompt: "OLD_STUCK_L1",
    fromLabel: "我",
  });
  await waitFor(() => turns.length === 1);
  const token1 = mgr._drainTokens.get(key);
  assert.ok(token1 > 0);

  // Simulate state desync where L1's rt looks orphaned while L1 is still suspended
  const rt = mgr._getRuntime(chat.id, dev.id);
  rt.busy = false;
  rt.inTurn = false;
  rt.compacting = false;
  rt.finalizingTurn = false;
  rt.zombieRecoveredAt = 0;
  rt.lastProgressAt = 0;
  mgr._queues.set(key, [
    {
      id: "qjob_l2_1",
      triggerPrompt: "NEW_ACTIVE_L2",
      originalTriggerPrompt: "NEW_ACTIVE_L2",
      fromLabel: "我",
      delivery: "queue",
      queuedAt: Date.now(),
      snippet: "NEW_ACTIVE_L2",
      resolve() {},
      reject() {},
    },
  ]);

  const recovered = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(recovered.length, 1);
  await waitFor(() => turns.length === 2);
  const token2 = mgr._drainTokens.get(key);
  assert.ok(token2 > token1, "new drain loop L2 must hold a newer monotonic token");

  // Hold L2 in preparingTurn=true to verify late L1 exit does NOT clobber exitRt or lock
  rt.preparingTurn = true;
  turns[0].reject(Object.assign(new Error("old loop finally exits"), { aborted: true, code: "TURN_ABORTED" }));
  await p1;

  assert.equal(mgr._draining.has(key), true, "late L1 exit must not delete L2's _draining lock");
  assert.equal(mgr._drainTokens.get(key), token2, "late L1 exit must not delete L2's drain token");
  assert.equal(rt.preparingTurn, true, "late L1 exit must not clobber L2's preparingTurn flag");
  assert.equal(finishNotices.length, 0, "late L1 exit must not emit turn finished for L2");
  assert.equal(releaseNotices.length, 0, "late L1 exit must not release leases owned by L2");

  // Finishing L2 cleanly releases lock, token, and fires turn-finished notifications once
  turns[1].resolve({ conversation_id: `conv_${dev.id}`, response: "L2_OK", workLog: [] });
  await waitFor(() => !mgr._draining.has(key));
  assert.equal(mgr._drainTokens.has(key), false);
  assert.equal(finishNotices.length, 1);
});

test("sendOwnerMessage pre-sweeps orphaned _draining lock before deferral check and sweepZombieBusyMembers emits chat_meta_delta", async (t) => {
  const dir = makeTempDir("owner-presweep-meta-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const metaDeltas = [];
  let devTurnResolve = null;
  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ memberId }) => ({
      alive: true,
      hasPendingTurn: true,
      conversationId: `conv_${memberId}`,
      sendTurn() {
        return new Promise((resolve) => {
          devTurnResolve = () => resolve({ conversation_id: `conv_${memberId}`, response: "DIRECT_OK", workLog: [] });
        });
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
  });
  mgr.onEvent((evt) => {
    if (evt?.type === "chat_meta_delta") metaDeltas.push(evt);
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "入口前置自愈与元数据广播", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");
  const rawDev = mgr.getRawChat(chat.id).members.find((m) => m.id === dev.id);
  const key = mgr._runtimeKey(chat.id, dev.id);

  // Seed orphaned _draining lock with empty queue
  const rt = mgr._getRuntime(chat.id, dev.id);
  rt.busy = false;
  rt.inTurn = false;
  rt.compacting = false;
  rt.finalizingTurn = false;
  rt.lastProgressAt = 0;
  rawDev.status = "error";
  mgr._draining.add(key);

  const sendPromise = mgr.sendOwnerMessage(chat.id, `@${dev.label} DIRECT_AFTER_ORPHAN`);
  await waitFor(() => typeof devTurnResolve === "function");

  // 1. Owner message committed DIRECTLY to timeline (never deferred / flashed into queued tray)
  const snapNow = mgr.getChat(chat.id);
  assert.equal(
    snapNow.timeline.some((e) => e.kind === "owner" && e.text === `@${dev.label} DIRECT_AFTER_ORPHAN`),
    true,
    "sendOwnerMessage must commit directly to timeline after pre-sweeping orphaned lock",
  );
  assert.equal(
    metaDeltas.some((ev) =>
      ev.chatId === chat.id &&
      ev.patch?.members?.some((m) =>
        m.id === dev.id &&
        m.runtime?.pendingJobs?.some((j) => j.pendingOwnerMessage === true && j.snippet.includes("DIRECT_AFTER_ORPHAN")),
      ),
    ),
    false,
    "message must not be queued as pendingOwnerMessage when only an orphaned lock existed",
  );

  // 2. sweepZombieBusyMembers emitted chat_meta_delta reflecting failed verification / reset state
  assert.ok(
    metaDeltas.some((ev) =>
      ev.chatId === chat.id &&
      ev.patch?.members?.some((m) => m.id === dev.id && m.runtime?.busy === false && m.runtime?.verification?.status === "failed"),
    ),
    "sweepZombieBusyMembers must emit chat_meta_delta after resetting zombie state",
  );

  devTurnResolve();
  await sendPromise;
  assert.equal(mgr._draining.has(key), false);
});

test("preparingTurn protects against stale alive=false session and _acquireMemberSession deletes dead session before pooled acquire", async (t) => {
  const dir = makeTempDir("dead-session-prep-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let sessionInMapDuringAcquire = "UNCHECKED";
  const fakePool = {
    async acquire({ profile }) {
      sessionInMapDuringAcquire = mgr._sessions.has(capturedKey);
      return {
        hitType: "cold",
        acquireMs: 1,
        profileKey: profile?.profileKey || "default",
        session: {
          alive: true,
          hasPendingTurn: true,
          conversationId: "conv_fresh_pool",
          async sendTurn() {
            return { conversation_id: "conv_fresh_pool", response: "OK", workLog: [] };
          },
          async abortTurn() {},
          close() {},
          async closeAndWait() {},
        },
      };
    },
    release() {},
    dropWarmSession() {},
    hintWarmProfile() {},
    getStats() {
      return {};
    },
  };

  let capturedKey = "";
  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionPoolManager: fakePool,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0 },
    logger: makeSilentLogger(),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "死会话准备期防护", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");
  const rawChat = mgr.getRawChat(chat.id);
  const rawDev = rawChat.members.find((m) => m.id === dev.id);
  capturedKey = mgr._runtimeKey(chat.id, dev.id);

  // 1. Watchdog must NOT kill when preparingTurn=true even if a stale alive=false session sits in _sessions
  const rt = mgr._getRuntime(chat.id, dev.id);
  rt.busy = true;
  rt.inTurn = true;
  rt.preparingTurn = true;
  rt.lastProgressAt = Date.now() - 30_000;
  mgr._draining.add(capturedKey);
  mgr._sessions.set(capturedKey, {
    alive: false,
    hasPendingTurn: false,
    close() {},
    async closeAndWait() {},
  });

  const sweptPreparing = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(sweptPreparing.length, 0, "preparingTurn=true must protect stale alive=false session from false kill");
  assert.equal(rt.busy, true);

  // 2. _acquireMemberSession must remove stale alive=false session BEFORE awaiting sessionPoolManager.acquire
  const acquired = await mgr._acquireMemberSession(rawChat, rawDev);
  assert.equal(sessionInMapDuringAcquire, false, "stale dead session must be deleted before pool acquire awaits");
  assert.equal(acquired.session.alive, true);

  // 3. Once preparingTurn=false, a genuinely dead session during active turn is still caught and recovered
  mgr._sessions.set(capturedKey, {
    alive: false,
    hasPendingTurn: false,
    close() {},
    async closeAndWait() {},
  });
  rt.preparingTurn = false;
  const sweptActive = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(sweptActive.length, 1);
  assert.match(sweptActive[0].reason, /已意外退出/);
  mgr._draining.delete(capturedKey);
});

test("moderator zombie recovery clears snapshot, restores savedWaitBarrier, and wakes moderator when active worker finishes", async (t) => {
  const dir = makeTempDir("zombie-mod-barrier-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const modPrompts = [];
  let modCalls = 0;
  let modReject = null;
  let workerResolve = null;

  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ role, memberId }) => ({
      alive: true,
      hasPendingTurn: true,
      conversationId: `conv_${memberId}`,
      sendTurn(prompt) {
        if (role === "moderator") {
          modCalls += 1;
          modPrompts.push(prompt);
          if (modCalls === 1) {
            return new Promise((_res, rej) => {
              modReject = rej;
            });
          }
          return Promise.resolve({ conversation_id: `conv_${memberId}`, response: "MOD_WOKE_AFTER_WORKER", workLog: [] });
        }
        return new Promise((res) => {
          workerResolve = () => res({ conversation_id: `conv_${memberId}`, response: "WORKER_LATE_DONE", workLog: [] });
        });
      },
      async abortTurn(reason) {
        if (role === "moderator" && modReject) {
          const rej = modReject;
          modReject = null;
          rej(Object.assign(new Error(reason || "aborted"), { aborted: true, code: "TURN_ABORTED" }));
        }
      },
      close() {},
      async closeAndWait() {},
    }),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({ title: "主管理僵尸恢复屏障", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const mod = chat.members.find((m) => m.role === "moderator");
  const dev = chat.members.find((m) => m.label === "dev-ui");
  const modKey = mgr._runtimeKey(chat.id, mod.id);

  // Start worker (non-auto) and arm a pre-existing wait barrier before moderator turn begins
  const pWorker = mgr._enqueueMemberTurn(chat.id, dev.id, {
    triggerPrompt: "[SLOW_WORKER]",
    fromLabel: "外部同步",
    isAutoHandoff: false,
  });
  await waitFor(() => typeof workerResolve === "function");
  mgr._autoReflowState.armWaitBarrier(chat.id, { reason: "moderator_yield", armedAt: Date.now() });

  const pMod = mgr.sendOwnerMessage(chat.id, "[MOD_STUCK_WITH_WORKER]");
  await waitFor(() => typeof modReject === "function");
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(chat.id), true);
  assert.equal(mgr._autoReflowState.hasWaitBarrier(chat.id), false, "beginModeratorTurn moves barrier into snapshot");

  // Make moderator look like a zombie (alive=true, hasPendingTurn=false)
  const modRt = mgr._getRuntime(chat.id, mod.id);
  modRt.preparingTurn = false;
  modRt.lastProgressAt = Date.now() - 20_000;
  mgr._sessions.get(modKey).hasPendingTurn = false;

  const recovered = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].memberId, mod.id);
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(chat.id), false, "zombie sweep must clear moderator turn snapshot");
  assert.equal(mgr._autoReflowState.getWaitBarrier(chat.id)?.reason, "moderator_yield", "savedWaitBarrier must be restored");
  await pMod;

  // Worker completes afterwards -> must trigger auto-reflow wakeup instead of ignore_and_record
  workerResolve();
  await pWorker;
  await waitFor(() => modCalls === 2);
  assert.match(modPrompts[1], /子角色完工自动回流/);
  assert.match(modPrompts[1], /WORKER_LATE_DONE/);
  assert.equal(mgr._autoReflowState.hasWaitBarrier(chat.id), false);
});

test("moderator zombie recovery flushes _pendingAutoReflows and handles unobservedCompletions, orphan barriers, pending questions, and skipDrainKeys", async (t) => {
  const dir = makeTempDir("zombie-mod-reflow-cases-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const modPrompts = [];
  const modRejects = new Map();
  let workerResolve = null;

  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ role, memberId, chatId }) => ({
      alive: true,
      hasPendingTurn: true,
      conversationId: `conv_${memberId}`,
      sendTurn(prompt) {
        const ownCmd = prompt.split("=== 来自").pop() || prompt;
        if (role === "moderator") {
          modPrompts.push({ chatId, prompt: ownCmd });
          if (ownCmd.includes("[HOLD_MOD_")) {
            return new Promise((_res, rej) => {
              modRejects.set(chatId, rej);
            });
          }
          return Promise.resolve({ conversation_id: `conv_${memberId}`, response: "MOD_RESUMED", workLog: [] });
        }
        if (ownCmd.includes("[WORKER_WAIT]")) {
          return new Promise((res) => {
            workerResolve = () => res({ conversation_id: `conv_${memberId}`, response: "UNOBSERVED_WORKER_DONE", workLog: [] });
          });
        }
        if (ownCmd.includes("[WORKER_ASK]")) {
          return Promise.resolve({
            conversation_id: `conv_${memberId}`,
            response: '请主人选择。\n```group-actions\n[{"type":"ask_user_question","questions":[{"header":"选择","question":"A/B？","options":[{"label":"A"},{"label":"B"}]}]}]\n```',
            workLog: [],
          });
        }
        return Promise.resolve({ conversation_id: `conv_${memberId}`, response: "WORKER_QUICK_DONE", workLog: [] });
      },
      async abortTurn(reason) {
        const rej = modRejects.get(chatId);
        if (role === "moderator" && rej) {
          modRejects.delete(chatId);
          rej(Object.assign(new Error(reason || "aborted"), { aborted: true, code: "TURN_ABORTED" }));
        }
      },
      close() {},
      async closeAndWait() {},
    }),
  });
  t.after(() => mgr.stop());

  const makeModZombie = (chatId, modId) => {
    const modKey = mgr._runtimeKey(chatId, modId);
    const modRt = mgr._getRuntime(chatId, modId);
    modRt.preparingTurn = false;
    modRt.lastProgressAt = Date.now() - 20_000;
    const s = mgr._sessions.get(modKey);
    if (s) s.hasPendingTurn = false;
  };

  // Case (b): _pendingAutoReflows flushed immediately when moderator zombie is swept with queuedLen === 0
  const cb = mgr.createChat({ title: "PendingReflow冲刷", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const modB = cb.members.find((m) => m.role === "moderator");
  const devB = cb.members.find((m) => m.label === "dev-ui");
  const pModB = mgr.sendOwnerMessage(cb.id, "[HOLD_MOD_B]");
  await waitFor(() => modRejects.has(cb.id));
  await mgr._enqueueMemberTurn(cb.id, devB.id, { triggerPrompt: "[WORKER_QUICK]", fromLabel: "派发", isAutoHandoff: true });
  await waitFor(() => mgr._pendingAutoReflows.has(cb.id));
  makeModZombie(cb.id, modB.id);
  const recB = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(recB.filter((r) => r.chatId === cb.id).length, 1);
  await pModB;
  await waitFor(() => modPrompts.some((p) => p.chatId === cb.id && p.prompt.includes("子角色完工自动回流")));
  await waitFor(() => !mgr.isMemberBusy(cb.id, modB.id) && !mgr._draining.has(mgr._runtimeKey(cb.id, modB.id)));
  assert.equal(modPrompts.filter((p) => p.chatId === cb.id).length, 2, "pending auto-reflow must fire exactly once");
  assert.equal(mgr._pendingAutoReflows.has(cb.id), false);

  // Case (c): sole worker completes into unobservedCompletions while moderator holds savedWaitBarrier -> sweep wakes moderator once
  const cc = mgr.createChat({ title: "Unobserved回流", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const modC = cc.members.find((m) => m.role === "moderator");
  const devC = cc.members.find((m) => m.label === "dev-ui");
  const pWC = mgr._enqueueMemberTurn(cc.id, devC.id, { triggerPrompt: "[WORKER_WAIT]", fromLabel: "同步", isAutoHandoff: false });
  await waitFor(() => typeof workerResolve === "function");
  mgr._autoReflowState.armWaitBarrier(cc.id, { reason: "moderator_yield", armedAt: Date.now() });
  const pModC = mgr.sendOwnerMessage(cc.id, "[HOLD_MOD_C]");
  await waitFor(() => modRejects.has(cc.id));
  workerResolve();
  workerResolve = null;
  await pWC;
  assert.equal(mgr._autoReflowState.getModeratorTurnSnapshot(cc.id)?.unobservedCompletions.length, 1);
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cc.id), false);
  makeModZombie(cc.id, modC.id);
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  await pModC;
  await waitFor(() => modPrompts.some((p) => p.chatId === cc.id && p.prompt.includes("UNOBSERVED_WORKER_DONE")));
  await waitFor(() => !mgr.isMemberBusy(cc.id, modC.id) && !mgr._draining.has(mgr._runtimeKey(cc.id, modC.id)));
  assert.equal(modPrompts.filter((p) => p.chatId === cc.id).length, 2, "unobserved completion reflow must fire exactly once");
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cc.id), false);
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(cc.id), false);

  // Case (c2): orphan savedWaitBarrier with no active workers and no unobservedCompletions is cleared on zombie recovery
  const co = mgr.createChat({ title: "孤儿屏障收口", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const modO = co.members.find((m) => m.role === "moderator");
  const devO = co.members.find((m) => m.label === "dev-ui");
  mgr._autoReflowState.armWaitBarrier(co.id, { reason: "moderator_yield", armedAt: Date.now() });
  const pModO = mgr.sendOwnerMessage(co.id, "[HOLD_MOD_O]");
  await waitFor(() => modRejects.has(co.id));
  makeModZombie(co.id, modO.id);
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  await pModO;
  assert.equal(mgr._autoReflowState.hasWaitBarrier(co.id), false, "orphan savedWaitBarrier must be cleared when no workers/unobserved remain");
  const modCountOBefore = modPrompts.filter((p) => p.chatId === co.id).length;
  await mgr.sendOwnerMessage(co.id, `@${devO.label} [WORKER_QUICK]`);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(modPrompts.filter((p) => p.chatId === co.id).length, modCountOBefore, "unrelated worker turn must not wake moderator");

  // Case (c3): unobservedCompletions blocked by pending worker ask_user_question clears barrier and suppresses wakeup
  const cq = mgr.createChat({ title: "待回答阻塞", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const modQ = cq.members.find((m) => m.role === "moderator");
  const devQ = cq.members.find((m) => m.label === "dev-ui");
  mgr._autoReflowState.armWaitBarrier(cq.id, { reason: "moderator_yield", armedAt: Date.now() });
  const pModQ = mgr.sendOwnerMessage(cq.id, "[HOLD_MOD_Q]");
  await waitFor(() => modRejects.has(cq.id));
  mgr._autoReflowState.recordWorkerCompletionDuringModeratorTurn(cq.id, { memberId: devQ.id, memberLabel: devQ.label, isAutoHandoff: true });
  await mgr._enqueueMemberTurn(cq.id, devQ.id, { triggerPrompt: "[WORKER_ASK]", fromLabel: "派发", isAutoHandoff: false });
  await waitFor(() => (mgr.getChat(cq.id).pendingQuestions || []).length === 1);
  makeModZombie(cq.id, modQ.id);
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  await pModQ;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cq.id), false);
  assert.equal(modPrompts.filter((p) => p.chatId === cq.id).length, 1, "pending ask_user_question must suppress unobserved wakeup");

  // Case (d): skipDrainKeys containing moderator key only clears snapshot & restores barrier without firing reflow
  const cd = mgr.createChat({ title: "skipDrainKeys边界", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const modD = cd.members.find((m) => m.role === "moderator");
  const modDKey = mgr._runtimeKey(cd.id, modD.id);
  mgr._autoReflowState.armWaitBarrier(cd.id, { reason: "auto_reflow_relay", armedAt: Date.now() });
  const pModD = mgr.sendOwnerMessage(cd.id, "[HOLD_MOD_D]");
  await waitFor(() => modRejects.has(cd.id));
  mgr._autoReflowState.recordWorkerCompletionDuringModeratorTurn(cd.id, { memberId: "w_d", memberLabel: "dev-ui", isAutoHandoff: true });
  mgr._pendingAutoReflows.set(cd.id, {
    memberId: "w_d",
    memberLabel: "dev-ui",
    reflowPrompt: "SHOULD_NOT_FLUSH_ON_SKIP",
    requestedAt: Date.now(),
    deferredBatchFallback: false,
    lastModIdx: -1,
    lastModTs: 0,
  });
  makeModZombie(cd.id, modD.id);
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0, skipDrainKeys: new Set([modDKey]) });
  await pModD;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(cd.id), false);
  assert.equal(mgr._autoReflowState.getWaitBarrier(cd.id)?.reason, "auto_reflow_relay");
  assert.equal(mgr._pendingAutoReflows.has(cd.id), true, "skipDrainKeys must not flush pending reflow inside sweep");
  assert.equal(modPrompts.filter((p) => p.chatId === cd.id).length, 1, "skipDrainKeys must not enqueue reflow inside sweep");
});

test("moderator zombie recovery respects archived/stopped/turnSeq-mismatch/orphan-turnSeq0 and clears stale deferredBatchFallback on worker zombie escalation", async (t) => {
  const dir = makeTempDir("zombie-mod-guards-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let modCalls = 0;
  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ memberId, role }) => ({
      alive: true,
      hasPendingTurn: true,
      conversationId: `conv_${memberId}`,
      async sendTurn() {
        if (role === "moderator") modCalls += 1;
        return { conversation_id: `conv_${memberId}`, response: "ACK", workLog: [] };
      },
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
  });
  t.after(() => mgr.stop());

  // 1. turnSeq mismatch: must NOT clear snapshot, must NOT restore barrier, must NOT flush pending reflow
  const cMismatch = mgr.createChat({ title: "turnSeq不匹配", initialRoles: [] });
  const modM = cMismatch.members.find((m) => m.role === "moderator");
  const modMKey = mgr._runtimeKey(cMismatch.id, modM.id);
  const rtM = mgr._getRuntime(cMismatch.id, modM.id);
  rtM.busy = true;
  rtM.inTurn = true;
  rtM.turnSeq = 7;
  rtM.lastProgressAt = Date.now() - 10_000;
  mgr._draining.delete(modMKey);
  mgr._autoReflowState.armWaitBarrier(cMismatch.id, { reason: "moderator_yield", armedAt: 100 });
  mgr._autoReflowState.beginModeratorTurn(cMismatch.id, { turnSeq: 8, hadActiveWorkersAtStart: true });
  mgr._autoReflowState.recordWorkerCompletionDuringModeratorTurn(cMismatch.id, { memberId: "w", memberLabel: "dev", isAutoHandoff: true });
  mgr._pendingAutoReflows.set(cMismatch.id, { memberId: "w", memberLabel: "dev", reflowPrompt: "STALE_CHECK", requestedAt: 100, deferredBatchFallback: false, lastModIdx: -1, lastModTs: 0 });
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(mgr._autoReflowState.getModeratorTurnSnapshot(cMismatch.id)?.turnSeq, 8, "mismatched turnSeq must not clear active snapshot");
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cMismatch.id), false, "mismatched turnSeq must not restore barrier");
  assert.equal(mgr._pendingAutoReflows.has(cMismatch.id), true, "mismatched turnSeq must not flush pending reflow");

  // 2. prevTurnSeq === 0 with orphan snapshot: clears orphan snapshot safely and cleans orphan barrier when idle
  const cZero = mgr.createChat({ title: "turnSeq0孤儿快照", initialRoles: [] });
  const modZ = cZero.members.find((m) => m.role === "moderator");
  const modZKey = mgr._runtimeKey(cZero.id, modZ.id);
  const rtZ = mgr._getRuntime(cZero.id, modZ.id);
  rtZ.busy = true;
  rtZ.inTurn = true;
  rtZ.turnSeq = 0;
  rtZ.lastProgressAt = Date.now() - 10_000;
  mgr._draining.delete(modZKey);
  mgr._autoReflowState.armWaitBarrier(cZero.id, { reason: "moderator_yield", armedAt: 100 });
  mgr._autoReflowState.beginModeratorTurn(cZero.id, { turnSeq: 5, hadActiveWorkersAtStart: false });
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(cZero.id), false, "prevTurnSeq=0 must clear orphan snapshot");
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cZero.id), false, "orphan restored barrier with no workers must be cleared");

  // 3. archived chat is skipped completely (neither snapshot nor barrier touched)
  const cArch = mgr.createChat({ title: "归档态", initialRoles: [] });
  const rawArch = mgr.getRawChat(cArch.id);
  const modA = rawArch.members.find((m) => m.role === "moderator");
  const rtA = mgr._getRuntime(cArch.id, modA.id);
  rtA.busy = true;
  rtA.inTurn = true;
  rtA.turnSeq = 12;
  rtA.lastProgressAt = Date.now() - 10_000;
  rawArch.status = "archived";
  mgr._autoReflowState.armWaitBarrier(cArch.id, { reason: "moderator_yield", armedAt: 100 });
  mgr._autoReflowState.beginModeratorTurn(cArch.id, { turnSeq: 12, hadActiveWorkersAtStart: true });
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(cArch.id), true);
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cArch.id), false);

  // 4. stopped manager clears matching snapshot without restoring barrier or flushing pending reflow
  const cStop = mgr.createChat({ title: "停机态", initialRoles: [] });
  const modS = cStop.members.find((m) => m.role === "moderator");
  const rtS = mgr._getRuntime(cStop.id, modS.id);
  rtS.busy = true;
  rtS.inTurn = true;
  rtS.turnSeq = 15;
  rtS.lastProgressAt = Date.now() - 10_000;
  mgr._autoReflowState.armWaitBarrier(cStop.id, { reason: "auto_reflow_relay", armedAt: 100 });
  mgr._autoReflowState.beginModeratorTurn(cStop.id, { turnSeq: 15, hadActiveWorkersAtStart: true });
  mgr._autoReflowState.recordWorkerCompletionDuringModeratorTurn(cStop.id, { memberId: "w", memberLabel: "dev", isAutoHandoff: true });
  mgr._pendingAutoReflows.set(cStop.id, { memberId: "w", memberLabel: "dev", reflowPrompt: "NO_FLUSH", requestedAt: 100, deferredBatchFallback: false, lastModIdx: -1, lastModTs: 0 });
  mgr._stopping = true;
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  mgr._stopping = false;
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(cStop.id), false);
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cStop.id), false, "stopping manager must not restore savedWaitBarrier");
  assert.equal(mgr._pendingAutoReflows.has(cStop.id), true, "stopping manager must not flush _pendingAutoReflows");

  // 5. non-moderator worker zombie escalation clears stale deferredBatchFallback (parity with normal error path)
  const cWorker = mgr.createChat({ title: "子角色僵尸清fallback", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const devW = cWorker.members.find((m) => m.label === "dev-ui");
  const devWKey = mgr._runtimeKey(cWorker.id, devW.id);
  const rtW = mgr._getRuntime(cWorker.id, devW.id);
  rtW.busy = true;
  rtW.inTurn = true;
  rtW.lastProgressAt = Date.now() - 10_000;
  mgr._draining.delete(devWKey);
  mgr._pendingAutoReflows.set(cWorker.id, {
    memberId: "",
    memberLabel: "旧批次",
    reflowPrompt: "STALE_FALLBACK",
    requestedAt: Date.now(),
    deferredBatchFallback: true,
    lastModIdx: -1,
    lastModTs: 0,
  });
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(mgr._pendingAutoReflows.has(cWorker.id), false, "worker zombie escalation must clear stale deferredBatchFallback");
  await waitFor(() => modCalls >= 1);

  // 6. P7 symmetry: stopping manager must neither delete _pendingAutoReflows nor escalate/clear _autoReflowState for worker zombie
  const cStopW = mgr.createChat({ title: "停机态子角色对称性", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const devStopW = cStopW.members.find((m) => m.label === "dev-ui");
  const rtStopW = mgr._getRuntime(cStopW.id, devStopW.id);
  rtStopW.busy = true;
  rtStopW.inTurn = true;
  rtStopW.lastProgressAt = Date.now() - 10_000;
  mgr._draining.delete(mgr._runtimeKey(cStopW.id, devStopW.id));
  mgr._autoReflowState.armWaitBarrier(cStopW.id, { reason: "moderator_yield", armedAt: 100 });
  mgr._pendingAutoReflows.set(cStopW.id, {
    memberId: "",
    memberLabel: "旧批次",
    reflowPrompt: "KEEP_ON_STOP",
    requestedAt: Date.now(),
    deferredBatchFallback: true,
    lastModIdx: -1,
    lastModTs: 0,
  });
  const modCallsBeforeStopW = modCalls;
  mgr._stopping = true;
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  mgr._stopping = false;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mgr._pendingAutoReflows.has(cStopW.id), true, "stopping sweep must not delete _pendingAutoReflows");
  assert.equal(mgr._autoReflowState.getWaitBarrier(cStopW.id)?.reason, "moderator_yield", "stopping sweep must not clear barrier via escalation");
  assert.equal(modCalls, modCallsBeforeStopW, "stopping sweep must not escalate worker zombie to moderator");
});

test("E2E repro: ask_user_question clears savedWaitBarrier and stale deferredBatchFallback never blocks orphan cleanup or fires on later unrelated abort", async (t) => {
  const dir = makeTempDir("zombie-deferred-repro-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const modPrompts = [];
  let modHoldReject = null;
  let dev2Resolve = null;
  let dev2AbortReject = null;

  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ role, memberId, memberLabel }) => ({
      alive: true,
      hasPendingTurn: true,
      conversationId: `conv_${memberId}`,
      sendTurn(prompt) {
        const ownCmd = prompt.split("=== 来自").pop() || prompt;
        if (role === "moderator") {
          modPrompts.push(ownCmd);
          if (ownCmd.includes("[DISPATCH_BATCH]")) {
            return Promise.resolve({
              conversation_id: `conv_${memberId}`,
              response:
                '并行派发。\n```group-actions\n' +
                JSON.stringify([
                  { type: "handoff", target: "dev-1", message: "[BATCH_DEV1]" },
                  { type: "handoff", target: "dev-3", message: "[BATCH_DEV3]" },
                ]) +
                "\n```",
              workLog: [],
            });
          }
          if (ownCmd.includes("[MOD_YIELD_CHECK]")) {
            return Promise.resolve({
              conversation_id: `conv_${memberId}`,
              response: "等待 dev-2 完成后再决定。",
              workLog: [],
            });
          }
          if (ownCmd.includes("[MOD_HOLD_ZOMBIE]")) {
            return new Promise((_res, rej) => {
              modHoldReject = rej;
            });
          }
          if (ownCmd.includes("[MOD_HOLD_ERR]")) {
            return new Promise((_res, rej) => {
              modHoldReject = rej;
            });
          }
          return Promise.resolve({ conversation_id: `conv_${memberId}`, response: "UNEXPECTED_WAKE", workLog: [] });
        }
        if (ownCmd.includes("[BATCH_DEV1]")) {
          return Promise.resolve({
            conversation_id: `conv_${memberId}`,
            response: '转交 dev-2。\n```group-actions\n[{"type":"handoff","target":"dev-2","message":"[DEV2_ASK_WAIT]"}]\n```',
            workLog: [],
          });
        }
        if (ownCmd.includes("[DEV2_ASK_WAIT]")) {
          return new Promise((res) => {
            dev2Resolve = () =>
              res({
                conversation_id: `conv_${memberId}`,
                response: '需要主人拍板。\n```group-actions\n[{"type":"ask_user_question","questions":[{"header":"选择","question":"A/B？","options":[{"label":"A"},{"label":"B"}]}]}]\n```',
                workLog: [],
              });
          });
        }
        if (ownCmd.includes("[DEV2_HOLD_ABORT]")) {
          return new Promise((_res, rej) => {
            dev2AbortReject = rej;
          });
        }
        return Promise.resolve({ conversation_id: `conv_${memberId}`, response: `${memberLabel || role}_OK`, workLog: [] });
      },
      async abortTurn(reason) {
        if (role === "moderator" && modHoldReject) {
          const rej = modHoldReject;
          modHoldReject = null;
          rej(Object.assign(new Error(reason || "aborted"), { aborted: true, code: "TURN_ABORTED" }));
        }
        if (role !== "moderator" && dev2AbortReject) {
          const rej = dev2AbortReject;
          dev2AbortReject = null;
          rej(Object.assign(new Error(reason || "aborted"), { aborted: true, code: "TURN_ABORTED" }));
        }
      },
      close() {},
      async closeAndWait() {},
    }),
  });
  t.after(() => mgr.stop());

  const chat = mgr.createChat({
    title: "deferredBatchFallback与clearWaitBarrier端到端反例",
    initialRoles: [
      { role: "dev", label: "dev-1" },
      { role: "dev", label: "dev-2" },
      { role: "dev", label: "dev-3" },
    ],
  });
  const mod = chat.members.find((m) => m.role === "moderator");
  const dev2 = chat.members.find((m) => m.label === "dev-2");
  const modKey = mgr._runtimeKey(chat.id, mod.id);

  // 1. Batch dispatches dev-1 + dev-3 -> dev-1 hands off to dev-2 -> _finalizeBatch writes deferredBatchFallback: true
  await mgr.sendOwnerMessage(chat.id, "[DISPATCH_BATCH]");
  await waitFor(() => typeof dev2Resolve === "function" && mgr._pendingAutoReflows.get(chat.id)?.deferredBatchFallback === true);

  // 2. Moderator yields while dev-2 is running -> arms moderator_yield barrier
  await mgr.sendOwnerMessage(chat.id, "[MOD_YIELD_CHECK]");
  await waitFor(() => mgr._autoReflowState.getWaitBarrier(chat.id)?.reason === "moderator_yield");

  // 3. Owner starts new moderator turn -> moves barrier into snap.savedWaitBarrier
  const pModHold = mgr.sendOwnerMessage(chat.id, "[MOD_HOLD_ZOMBIE]");
  await waitFor(() => typeof modHoldReject === "function");
  assert.equal(mgr._autoReflowState.hasWaitBarrier(chat.id), false);
  assert.equal(mgr._autoReflowState.getModeratorTurnSnapshot(chat.id)?.savedWaitBarrier?.reason, "moderator_yield");

  // 4. dev-2 ends with ask_user_question -> must clear snap.savedWaitBarrier as well
  dev2Resolve();
  await waitFor(() => (mgr.getChat(chat.id).pendingQuestions || []).length === 1);
  assert.equal(mgr._autoReflowState.getModeratorTurnSnapshot(chat.id)?.savedWaitBarrier, null);

  // 5. Moderator turns zombie -> sweep must leave NO barrier and NO stale deferredBatchFallback
  const modRt = mgr._getRuntime(chat.id, mod.id);
  modRt.preparingTurn = false;
  modRt.lastProgressAt = Date.now() - 20_000;
  mgr._sessions.get(modKey).hasPendingTurn = false;
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  await pModHold;
  assert.equal(mgr._autoReflowState.hasWaitBarrier(chat.id), false);
  assert.equal(mgr._pendingAutoReflows.has(chat.id), false);
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(chat.id), false);

  // 6. Unrelated dev-2 completion must NOT wake moderator
  const modCountBefore = modPrompts.length;
  await mgr.sendOwnerMessage(chat.id, "@dev-2 [UNRELATED]");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(modPrompts.length, modCountBefore, "unrelated @dev-2 completion must not wake moderator");

  // 7. Unrelated dev-2 abort must NOT fire stale deferredBatchFallback
  const pHoldAbort = mgr.sendOwnerMessage(chat.id, "@dev-2 [DEV2_HOLD_ABORT]");
  await waitFor(() => typeof dev2AbortReject === "function");
  await mgr.abortMemberTurn(chat.id, dev2.id, "取消无关任务");
  await pHoldAbort.catch(() => {});
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(modPrompts.length, modCountBefore, "unrelated @dev-2 abort must not flush old batch fallback");

  // 8. Also cover normal non-zombie moderator error path: ask_user_question clears savedWaitBarrier so error restore does not resurrect it
  const cErr = mgr.createChat({ title: "普通报错不复活屏障", initialRoles: [{ role: "dev", label: "dev-2" }] });
  const modErr = cErr.members.find((m) => m.role === "moderator");
  dev2Resolve = null;
  const pDevErr = mgr._enqueueMemberTurn(cErr.id, cErr.members.find((m) => m.label === "dev-2").id, {
    triggerPrompt: "[DEV2_ASK_WAIT]",
    fromLabel: "派发",
    isAutoHandoff: false,
  });
  await waitFor(() => typeof dev2Resolve === "function");
  mgr._autoReflowState.armWaitBarrier(cErr.id, { reason: "moderator_yield", armedAt: Date.now() });
  const pModErr = mgr.sendOwnerMessage(cErr.id, "[MOD_HOLD_ERR]");
  await waitFor(() => typeof modHoldReject === "function");
  dev2Resolve();
  await pDevErr;
  const rejErr = modHoldReject;
  modHoldReject = null;
  rejErr(new Error("transient network error"));
  await pModErr.catch(() => {});
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cErr.id), false, "error path must not resurrect barrier cleared by ask_user_question");
  assert.equal(mgr._autoReflowState.hasActiveModeratorTurn(cErr.id), false);
  assert.ok(modErr);
});

test("moderator zombie handles delayed hung unwind token switch, double mod+dev zombie, and pendingReflow relay upgrade", async (t) => {
  const dir = makeTempDir("zombie-mod-adversarial-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const modTurns = [];
  const workerResolves = new Map();

  const mgr = new CollabChatManager({
    rootDir: dir,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 0, verifyMaxAttempts: 0 },
    logger: makeSilentLogger(),
    sessionFactory: ({ role, memberId, chatId }) => ({
      alive: true,
      hasPendingTurn: true,
      conversationId: `conv_${memberId}`,
      sendTurn(prompt) {
        const ownCmd = prompt.split("=== 来自").pop() || prompt;
        if (role === "moderator") {
          return new Promise((resolve, reject) => {
            modTurns.push({ chatId, prompt: ownCmd, resolve, reject });
            if (!ownCmd.includes("[HUNG_MOD]")) {
              resolve({ conversation_id: `conv_${memberId}`, response: "MOD_OK", workLog: [] });
            }
          });
        }
        return new Promise((resolve) => {
          workerResolves.set(chatId, () => resolve({ conversation_id: `conv_${memberId}`, response: "ACTIVE_WORKER_DONE", workLog: [] }));
        });
      },
      // Deliberately do NOT reject sendTurn so L1 stays hung past ZOMBIE_UNWIND_GRACE_MS!
      async abortTurn() {},
      close() {},
      async closeAndWait() {},
    }),
  });
  t.after(() => mgr.stop());

  // 1. Delayed/hung unwind -> second sweep promotes isOrphanedLock:true, rotates drainToken, executes reflow, and ignores late old exit
  const cHung = mgr.createChat({ title: "延迟退栈二次切token", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const modH = cHung.members.find((m) => m.role === "moderator");
  const modHKey = mgr._runtimeKey(cHung.id, modH.id);
  const pHung = mgr.sendOwnerMessage(cHung.id, "[HUNG_MOD]");
  await waitFor(() => modTurns.some((t) => t.chatId === cHung.id && t.prompt.includes("[HUNG_MOD]")));
  const token1 = mgr._drainTokens.get(modHKey);
  mgr._pendingAutoReflows.set(cHung.id, {
    memberId: "w_h",
    memberLabel: "dev-ui",
    reflowPrompt: "HUNG_REFLOW_PAYLOAD",
    requestedAt: Date.now(),
    deferredBatchFallback: false,
    lastModIdx: -1,
    lastModTs: 0,
  });
  const rtH = mgr._getRuntime(cHung.id, modH.id);
  const t0 = Date.now();
  rtH.preparingTurn = false;
  rtH.lastProgressAt = t0 - 10_000;
  mgr._sessions.get(modHKey).hasPendingTurn = false;
  const firstSweep = mgr.sweepZombieBusyMembers({ now: t0, zombieGraceMs: 0 });
  assert.equal(firstSweep.length, 1);
  assert.equal(mgr._pendingAutoReflows.has(cHung.id), false, "first sweep enqueues pending reflow");
  assert.equal((mgr._queues.get(modHKey) || []).length, 1, "reflow waits behind hung L1 during unwind grace window");

  // Advance past ZOMBIE_UNWIND_GRACE_MS (5000ms) -> second sweep treats lock as orphaned and switches drainToken
  const secondSweep = mgr.sweepZombieBusyMembers({ now: t0 + 6_000, zombieGraceMs: 0 });
  assert.equal(secondSweep.length, 1);
  assert.match(secondSweep[0].reason, /排空锁/);
  await waitFor(() => modTurns.some((t) => t.chatId === cHung.id && t.prompt.includes("HUNG_REFLOW_PAYLOAD")));
  const token2 = mgr._drainTokens.get(modHKey);
  if (token2 !== undefined) assert.ok(token2 > token1);
  // Late exit of old hung turn L1 must not clobber barrier/lock or throw
  const oldTurn = modTurns.find((t) => t.chatId === cHung.id && t.prompt.includes("[HUNG_MOD]"));
  oldTurn.reject(Object.assign(new Error("late hung exit"), { aborted: true, code: "TURN_ABORTED" }));
  await pHung;
  await waitFor(() => !mgr._draining.has(modHKey));

  // 2. pendingAutoReflows upgraded to auto_reflow_relay when moderator zombie is swept while active worker still runs
  const cRelay = mgr.createChat({ title: "pending转relay", initialRoles: [{ role: "dev", label: "dev-ui" }] });
  const modR = cRelay.members.find((m) => m.role === "moderator");
  const devR = cRelay.members.find((m) => m.label === "dev-ui");
  const modRKey = mgr._runtimeKey(cRelay.id, modR.id);
  const pWorkerR = mgr._enqueueMemberTurn(cRelay.id, devR.id, { triggerPrompt: "[SLOW_R]", fromLabel: "同步", isAutoHandoff: false });
  await waitFor(() => workerResolves.has(cRelay.id));
  const rtR = mgr._getRuntime(cRelay.id, modR.id);
  rtR.busy = true;
  rtR.inTurn = true;
  rtR.turnSeq = 21;
  rtR.lastProgressAt = Date.now() - 10_000;
  mgr._draining.delete(modRKey);
  mgr._autoReflowState.beginModeratorTurn(cRelay.id, { turnSeq: 21, hadActiveWorkersAtStart: true });
  mgr._pendingAutoReflows.set(cRelay.id, {
    memberId: "w_r",
    memberLabel: "dev-prev",
    reflowPrompt: "UPGRADE_TO_RELAY",
    requestedAt: Date.now(),
    deferredBatchFallback: false,
    lastModIdx: -1,
    lastModTs: 0,
  });
  mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
  assert.equal(mgr._pendingAutoReflows.has(cRelay.id), false, "pending reflow should convert to auto_reflow_relay while worker is active");
  assert.equal(mgr._autoReflowState.getWaitBarrier(cRelay.id)?.reason, "auto_reflow_relay");
  workerResolves.get(cRelay.id)();
  await pWorkerR;
  await waitFor(() => modTurns.some((t) => t.chatId === cRelay.id && t.prompt.includes("ACTIVE_WORKER_DONE")));
  assert.equal(mgr._autoReflowState.hasWaitBarrier(cRelay.id), false);

  // 3. Double mod + dev zombie in a single sweep (both member orders: mod-first and dev-first)
  for (const modFirst of [true, false]) {
    const cBoth = mgr.createChat({ title: modFirst ? "双僵尸mod先" : "双僵尸dev先", initialRoles: [{ role: "dev", label: "dev-ui" }] });
    const rawBoth = mgr.getRawChat(cBoth.id);
    const modB = rawBoth.members.find((m) => m.role === "moderator");
    const devB = rawBoth.members.find((m) => m.label === "dev-ui");
    rawBoth.members = modFirst ? [modB, devB] : [devB, modB];
    const rtModB = mgr._getRuntime(cBoth.id, modB.id);
    const rtDevB = mgr._getRuntime(cBoth.id, devB.id);
    rtModB.busy = true;
    rtModB.inTurn = true;
    rtModB.turnSeq = 30;
    rtModB.lastProgressAt = Date.now() - 10_000;
    rtDevB.busy = true;
    rtDevB.inTurn = true;
    rtDevB.lastProgressAt = Date.now() - 10_000;
    mgr._draining.delete(mgr._runtimeKey(cBoth.id, modB.id));
    mgr._draining.delete(mgr._runtimeKey(cBoth.id, devB.id));
    mgr._autoReflowState.armWaitBarrier(cBoth.id, { reason: "moderator_yield", armedAt: 100 });
    mgr._autoReflowState.beginModeratorTurn(cBoth.id, { turnSeq: 30, hadActiveWorkersAtStart: true });
    mgr._pendingAutoReflows.set(cBoth.id, {
      memberId: "",
      memberLabel: "旧批次",
      reflowPrompt: "STALE_DOUBLE_ZOMBIE_FALLBACK",
      requestedAt: Date.now(),
      deferredBatchFallback: true,
      lastModIdx: -1,
      lastModTs: 0,
    });
    const rec = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 0 });
    assert.ok(rec.filter((r) => r.chatId === cBoth.id).length >= 1);
    assert.equal(
      mgr.getChat(cBoth.id).timeline.filter((e) => e.meta?.eventType === "zombie_busy_recovered").length,
      2,
      `both mod and dev zombies must be recovered (modFirst=${modFirst})`,
    );
    assert.equal(mgr._pendingAutoReflows.has(cBoth.id), false, `stale deferredBatchFallback must be cleared (modFirst=${modFirst})`);
    await waitFor(() => modTurns.some((t) => t.chatId === cBoth.id && t.prompt.includes("系统完工自检升级")));
    assert.equal(mgr._autoReflowState.hasWaitBarrier(cBoth.id), false);
  }
});
