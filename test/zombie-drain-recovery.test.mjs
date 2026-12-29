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
