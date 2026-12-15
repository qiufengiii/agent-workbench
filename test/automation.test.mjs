import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import {
  AutomationStore,
  MAX_INTERVAL_MINUTES,
  MAX_RUN_HISTORY,
  MIN_INTERVAL_MINUTES,
  computeNextCronRun,
  computeNextCronRuns,
  parseCronExpression,
  parseStrictIntervalMinutes,
  validateCronExpression,
} from "../src/automation-store.mjs";
import { AutomationRunner } from "../src/automation-runner.mjs";

function makeTempDir(prefix = "workbench-auto-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

test("Cron parser supports *, */n, a-b, a,b, Sunday 0/7, Vixie DOM/DOW OR semantics, and validation", () => {
  // Basic valid expressions
  const parsedEvery15 = parseCronExpression("*/15 * * * *");
  assert.deepEqual(parsedEvery15.minute.sorted, [0, 15, 30, 45]);

  // Sunday as 0 and 7, plus range 5-7 -> Friday(5), Saturday(6), Sunday(0)
  const parsedSun7 = parseCronExpression("0 9 * * 7");
  assert.deepEqual(parsedSun7.dayOfWeek.sorted, [0]);
  const parsedWeekendRange = parseCronExpression("30 8 * * 5-7");
  assert.deepEqual(parsedWeekendRange.dayOfWeek.sorted, [0, 5, 6]);

  // Comma + step + range
  const parsedComplex = parseCronExpression("0,30 8-12/2 1,15 * *");
  assert.deepEqual(parsedComplex.minute.sorted, [0, 30]);
  assert.deepEqual(parsedComplex.hour.sorted, [8, 10, 12]);
  assert.deepEqual(parsedComplex.dayOfMonth.sorted, [1, 15]);

  // Compute next 3 runs for */15 * * * * from 2026-06-01 10:02:30 local time
  const base = new Date(2026, 5, 1, 10, 2, 30, 0).getTime();
  const next3 = computeNextCronRuns("*/15 * * * *", 3, base);
  assert.equal(next3.length, 3);
  assert.deepEqual(
    next3.map((ts) => [new Date(ts).getHours(), new Date(ts).getMinutes()]),
    [
      [10, 15],
      [10, 30],
      [10, 45],
    ],
  );

  // Vixie Cron: both DOM (15) and DOW (1 = Monday) restricted -> matches EITHER 15th OR Monday
  // 2026-06-01 is Monday! Starting from 2026-05-31 23:00 -> next is 2026-06-01 09:00 (Monday)
  const may31 = new Date(2026, 4, 31, 23, 0, 0, 0).getTime();
  const vixieNext = computeNextCronRun("0 9 15 * 1", may31);
  const vixieDate = new Date(vixieNext);
  assert.equal(vixieDate.getFullYear(), 2026);
  assert.equal(vixieDate.getMonth(), 5); // June
  assert.equal(vixieDate.getDate(), 1);
  assert.equal(vixieDate.getHours(), 9);

  // Leap day check: 2028 is a leap year
  const beforeLeap = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();
  const leapNext = computeNextCronRun("0 0 29 2 *", beforeLeap);
  assert.ok(leapNext);
  const leapDate = new Date(leapNext);
  assert.equal(leapDate.getFullYear(), 2028);
  assert.equal(leapDate.getMonth(), 1);
  assert.equal(leapDate.getDate(), 29);

  // Invalid expressions
  const invalidCases = [
    "",
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 13 *",
    "* * * * 8",
    "*/0 * * * *",
    "10-5 * * * *",
    "1,,2 * * * *",
    "abc * * * *",
    "0 0 31 2 *", // Feb 31 never exists
  ];
  for (const expr of invalidCases) {
    const res = validateCronExpression(expr);
    assert.equal(res.valid, false, `Expected cron "${expr}" to be invalid`);
  }
});

test("AutomationStore CRUD, persistence, reload recovery, and 100-run history cap", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const filePath = path.join(tmpDir, "state", "automations.json");
  const store = new AutomationStore({ filePath, logger: makeSilentLogger() });
  assert.deepEqual(store.list(), []);

  // Validation errors
  assert.throws(() => store.create({ name: "", prompt: "hi", scheduleType: "cron", cronExpr: "* * * * *" }), (e) => e.statusCode === 400);
  assert.throws(() => store.create({ name: "t", prompt: "", scheduleType: "cron", cronExpr: "* * * * *" }), (e) => e.statusCode === 400);
  assert.throws(() => store.create({ name: "t", prompt: "hi", scheduleType: "cron", cronExpr: "bad" }), (e) => e.statusCode === 400);
  assert.throws(() => store.create({ name: "t", prompt: "hi", scheduleType: "interval", intervalMinutes: 0 }), (e) => e.statusCode === 400);
  assert.throws(() => store.create({ name: "t", prompt: "hi", scheduleType: "once", runAt: "not-a-date" }), (e) => e.statusCode === 400);
  assert.throws(() => store.create({ name: "t", prompt: "hi", scheduleType: "cron", cronExpr: "* * * * *", permissionMode: "root" }), (e) => e.statusCode === 400);

  const now = new Date(2026, 6, 10, 8, 0, 0, 0).getTime();
  const cronTask = store.create(
    {
      name: "晨间巡检",
      scheduleType: "cron",
      cronExpr: "0 9 * * 1-5",
      prompt: "检查昨晚构建状态",
      workspaceId: "ws_1",
      cwd: "/tmp/repo",
      model: "gemini-pro",
      effort: "high",
      permissionMode: "safe_auto",
      isolateWorktree: true,
      notifyMacOs: true,
      sendToKimSessionId: "channel_group_123",
    },
    { nowMs: now },
  );
  assert.match(cronTask.id, /^auto_\d+_[a-f0-9]+$/);
  assert.equal(cronTask.enabled, true);
  assert.equal(cronTask.nextRunAt, new Date(2026, 6, 10, 9, 0, 0, 0).getTime());
  assert.equal(cronTask.isolateWorktree, true);
  assert.equal(cronTask.notifyMacOs, true);
  assert.equal(cronTask.sendToKimSessionId, "channel_group_123");
  assert.equal(store.getActiveCount(), 1);

  const intervalTask = store.create(
    {
      name: "每 30 分钟心跳",
      scheduleType: "interval",
      intervalMinutes: 30,
      prompt: "检查服务健康",
    },
    { nowMs: now },
  );
  assert.equal(intervalTask.nextRunAt, now + 30 * 60_000);

  const onceTs = now + 3_600_000;
  const onceTask = store.create(
    {
      name: "单次发布提醒",
      scheduleType: "once",
      runAt: onceTs,
      prompt: "生成发布清单",
    },
    { nowMs: now },
  );
  assert.equal(onceTask.nextRunAt, onceTs);
  assert.equal(store.getActiveCount(), 3);

  // Toggle disables and clears nextRunAt, then re-enables
  const toggledOff = store.toggle(cronTask.id, false, { nowMs: now });
  assert.equal(toggledOff.enabled, false);
  assert.equal(toggledOff.nextRunAt, 0);
  assert.equal(store.getActiveCount(), 2);

  const toggledOn = store.toggle(cronTask.id, true, { nowMs: now });
  assert.equal(toggledOn.enabled, true);
  assert.equal(toggledOn.nextRunAt, new Date(2026, 6, 10, 9, 0, 0, 0).getTime());

  // Record 115 runs -> history must be capped at MAX_RUN_HISTORY (100)
  for (let i = 0; i < 115; i++) {
    const { run } = store.recordRunStart(intervalTask.id, {
      trigger: "schedule",
      startedAt: now + i * 1000,
    });
    store.recordRunFinish(run.id, {
      status: "success",
      finishedAt: now + i * 1000 + 250,
      chatId: `chat_${i}`,
      summary: `run ${i}`,
    });
  }
  const runs = store.listRuns(intervalTask.id);
  assert.equal(runs.length, MAX_RUN_HISTORY);
  assert.equal(runs[0].summary, "run 114"); // newest first
  assert.equal(store.get(intervalTask.id).runCount, 115);

  // Simulate an in-flight run persisted before crash, then reload in fresh store
  store.recordRunStart(cronTask.id, { trigger: "manual", startedAt: now + 200_000 });
  const reloaded = new AutomationStore({ filePath, logger: makeSilentLogger() });
  assert.equal(reloaded.list().length, 3);
  assert.equal(reloaded.get(cronTask.id).lastStatus, "interrupted");
  assert.equal(reloaded.listRuns(cronTask.id)[0].status, "interrupted");

  // Delete cleans up task and its runs
  reloaded.delete(intervalTask.id);
  assert.equal(reloaded.get(intervalTask.id), null);
  assert.equal(reloaded.listRuns(intervalTask.id).length, 0);
  assert.throws(() => reloaded.delete("auto_missing"), (e) => e.statusCode === 404);
});

test("AutomationRunner schedules due tasks, enforces per-task re-entrancy lock, handles errors, and emits events", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const filePath = path.join(tmpDir, "automations.json");
  let fakeNow = new Date(2026, 8, 1, 10, 0, 0, 0).getTime();
  const store = new AutomationStore({ filePath, logger: makeSilentLogger() });

  const events = [];
  const execCalls = [];
  let releaseSlowTask = null;

  const slowTask = store.create(
    {
      name: "慢速巡检",
      scheduleType: "interval",
      intervalMinutes: 10,
      prompt: "慢任务",
    },
    { nowMs: fakeNow - 11 * 60_000 }, // already due at fakeNow
  );

  const errorTask = store.create(
    {
      name: "会失败的任务",
      scheduleType: "once",
      runAt: fakeNow - 1000, // already due
      prompt: "触发异常",
    },
    { nowMs: fakeNow - 60_000 },
  );

  const futureTask = store.create(
    {
      name: "未来任务",
      scheduleType: "interval",
      intervalMinutes: 60,
      prompt: "尚未到期",
    },
    { nowMs: fakeNow },
  );

  const runner = new AutomationRunner({
    store,
    logger: makeSilentLogger(),
    tickIntervalMs: 15_000,
    nowFn: () => fakeNow,
    onEvent: (ev) => events.push(ev),
    executeTask: async (task) => {
      execCalls.push(task.id);
      if (task.id === slowTask.id) {
        await new Promise((resolve) => {
          releaseSlowTask = resolve;
        });
        return { chatId: "chat_slow_1", summary: "巡检全部通过" };
      }
      if (task.id === errorTask.id) {
        throw new Error("模拟远端超时");
      }
      return { chatId: "chat_future_1", summary: "ok" };
    },
  });

  // Start tick while slowTask blocks
  const tick1Promise = runner.tick(fakeNow);
  // Wait a microtask so locks are acquired and errorTask finishes
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(runner.isTaskRunning(slowTask.id), true);
  // Concurrent tick & manual runNow on slowTask must be blocked by per-task lock
  const concurrentManual = await runner.runNow(slowTask.id);
  assert.equal(concurrentManual.skipped, true);
  assert.equal(concurrentManual.reason, "already_running");

  const tick2Results = await runner.tick(fakeNow);
  assert.equal(tick2Results.length, 0); // slowTask locked, errorTask already completed & disabled, futureTask not due

  // Meanwhile, manual runNow on a DIFFERENT task (futureTask) executes concurrently without blocking!
  const otherRes = await runner.runNow(futureTask.id);
  assert.equal(otherRes.skipped, false);
  assert.equal(otherRes.ok, true);
  assert.equal(otherRes.run.chatId, "chat_future_1");

  // Release slowTask
  fakeNow += 5_000;
  releaseSlowTask();
  await tick1Promise;

  assert.equal(runner.isTaskRunning(slowTask.id), false);
  assert.equal(execCalls.filter((id) => id === slowTask.id).length, 1);

  // Verify slowTask succeeded & advanced nextRunAt
  const slowAfter = store.get(slowTask.id);
  assert.equal(slowAfter.lastStatus, "success");
  assert.equal(slowAfter.lastChatId, "chat_slow_1");
  assert.equal(slowAfter.runCount, 1);
  assert.equal(slowAfter.nextRunAt, fakeNow + 10 * 60_000);

  // Verify errorTask recorded error AND one-shot disabled itself
  const errAfter = store.get(errorTask.id);
  assert.equal(errAfter.lastStatus, "error");
  assert.match(errAfter.lastError, /模拟远端超时/);
  assert.equal(errAfter.enabled, false);
  assert.equal(errAfter.nextRunAt, 0);

  // Verify lifecycle events emitted
  assert.ok(events.some((e) => e.type === "automation_run_started" && e.taskId === slowTask.id));
  assert.ok(events.some((e) => e.type === "automation_run_finished" && e.taskId === slowTask.id && e.ok === true));
  assert.ok(events.some((e) => e.type === "automation_run_finished" && e.taskId === errorTask.id && e.ok === false));
  assert.ok(events.some((e) => e.type === "automation_updated"));

  runner.destroy();
});

test("AutomationRunner start/stop periodic timer executes due tasks cleanly", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new AutomationStore({
    filePath: path.join(tmpDir, "automations.json"),
    logger: makeSilentLogger(),
  });
  const now = Date.now();
  const task = store.create({
    name: "定时测试",
    scheduleType: "once",
    runAt: now - 500,
    prompt: "ping",
  });

  let ranCount = 0;
  const runner = new AutomationRunner({
    store,
    tickIntervalMs: 100,
    logger: makeSilentLogger(),
    executeTask: async () => {
      ranCount += 1;
      return { summary: "pong" };
    },
  });

  runner.start();
  assert.equal(runner.isStarted(), true);
  await new Promise((r) => setTimeout(r, 260));
  runner.stop();
  await runner.waitForIdle();

  assert.equal(runner.isStarted(), false);
  assert.equal(ranCount, 1);
  assert.equal(store.get(task.id).enabled, false);
  runner.destroy();
});

test("window.WorkbenchAutomationsPanel exposes required API contract and tracks activeCount via handleEvent", () => {
  const src = fs.readFileSync(path.resolve("src/ui/automations-panel.js"), "utf8");
  const sandbox = { window: {}, console, setTimeout, clearTimeout, Date, Number, Math, String, Array, Object, Set, Map, RegExp, Error, Promise };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: "automations-panel.js" });

  const panel = sandbox.window.WorkbenchAutomationsPanel;
  assert.equal(typeof panel.init, "function");
  assert.equal(typeof panel.renderInto, "function");
  assert.equal(typeof panel.refresh, "function");
  assert.equal(typeof panel.handleEvent, "function");
  assert.equal(typeof panel.getActiveCount, "function");

  let observedCount = -1;
  panel.init({
    api: async () => ({ tasks: [] }),
    onActiveCountChange: (c) => {
      observedCount = c;
    },
  });
  assert.equal(panel.getActiveCount(), 0);

  panel.handleEvent({
    type: "automation_updated",
    tasks: [
      { id: "a1", name: "t1", enabled: true },
      { id: "a2", name: "t2", enabled: false },
      { id: "a3", name: "t3", enabled: true },
    ],
  });
  assert.equal(panel.getActiveCount(), 2);
  assert.equal(observedCount, 2);

  panel.handleEvent({ type: "automation_updated", action: "deleted", taskId: "a1" });
  assert.equal(panel.getActiveCount(), 1);
  assert.equal(observedCount, 1);
});

test("parseStrictIntervalMinutes and AutomationStore.create/update strictly validate intervalMinutes (Defect C) and keep atomic persist on failure", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Valid positive safe integers & strict decimal positive integer strings normalize to number
  assert.equal(parseStrictIntervalMinutes(MIN_INTERVAL_MINUTES), 1);
  assert.equal(parseStrictIntervalMinutes(5), 5);
  assert.equal(parseStrictIntervalMinutes("5"), 5);
  assert.equal(parseStrictIntervalMinutes("  30  "), 30);
  assert.equal(parseStrictIntervalMinutes(MAX_INTERVAL_MINUTES), 525_600);
  assert.equal(parseStrictIntervalMinutes("525600"), 525_600);

  const invalidValues = [
    true,
    false,
    null,
    undefined,
    [5],
    ["5"],
    { valueOf: () => 5 },
    "",
    "   ",
    "0",
    "05",
    "5.0",
    "5.5",
    "0x5",
    "0b101",
    "0o7",
    "1e2",
    "+5",
    "-5",
    "5min",
    0,
    -0,
    -5,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    MAX_INTERVAL_MINUTES + 1,
    "525601",
    Number.MAX_SAFE_INTEGER + 1,
  ];

  const filePath = path.join(tmpDir, "state", "automations.json");
  const store = new AutomationStore({ filePath, logger: makeSilentLogger() });
  const created = store.create({
    name: "合法间隔任务",
    prompt: "检查服务",
    scheduleType: "interval",
    intervalMinutes: " 5 ",
  });
  assert.equal(created.intervalMinutes, 5);
  assert.equal(typeof created.intervalMinutes, "number");

  for (const bad of invalidValues) {
    assert.throws(
      () => parseStrictIntervalMinutes(bad),
      (e) => e.statusCode === 400,
      `parseStrictIntervalMinutes should reject ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => store.create({ name: "坏间隔", prompt: "ping", scheduleType: "interval", intervalMinutes: bad }),
      (e) => e.statusCode === 400,
      `store.create should reject intervalMinutes=${JSON.stringify(bad)}`,
    );
    if (bad !== undefined) {
      assert.throws(
        () => store.update(created.id, { scheduleType: "interval", intervalMinutes: bad }),
        (e) => e.statusCode === 400,
        `store.update should reject intervalMinutes=${JSON.stringify(bad)}`,
      );
    }
  }

  // Switching a cron task to interval without providing intervalMinutes must also throw 400
  const cronTask = store.create({ name: "切换测试", prompt: "ping", scheduleType: "cron", cronExpr: "0 9 * * *" });
  assert.throws(
    () => store.update(cronTask.id, { scheduleType: "interval" }),
    (e) => e.statusCode === 400,
  );
  store.delete(cronTask.id);

  // Update with valid decimal string normalizes to number
  const updated = store.update(created.id, { intervalMinutes: "15" });
  assert.equal(updated.intervalMinutes, 15);
  assert.equal(typeof updated.intervalMinutes, "number");

  // Atomic create rollback: if _persist fails, no phantom task is left in memory
  const origPersist = store._persist.bind(store);
  store._persist = () => {
    throw new Error("disk full");
  };
  assert.throws(
    () => store.create({ name: "写盘失败任务", prompt: "ping", scheduleType: "interval", intervalMinutes: 10 }),
    /disk full/,
  );
  store._persist = origPersist;
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].id, created.id);
});
