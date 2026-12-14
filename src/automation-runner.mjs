export const DEFAULT_TICK_INTERVAL_MS = 15_000;

export class AutomationRunner {
  constructor({
    store,
    executeTask,
    onEvent = null,
    logger = console,
    tickIntervalMs = DEFAULT_TICK_INTERVAL_MS,
    nowFn = () => Date.now(),
  } = {}) {
    if (!store) {
      throw new TypeError("AutomationRunner requires a store instance");
    }
    if (typeof executeTask !== "function") {
      throw new TypeError("AutomationRunner requires an executeTask function");
    }
    this.store = store;
    this.executeTask = executeTask;
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    this.logger = logger || console;
    this.tickIntervalMs = Math.max(100, Math.floor(Number(tickIntervalMs) || DEFAULT_TICK_INTERVAL_MS));
    this.nowFn = typeof nowFn === "function" ? nowFn : () => Date.now();

    this._timer = null;
    this._started = false;
    this._runningTasks = new Map(); // taskId -> { runId, startedAt, promise }
    this._listeners = new Set();
    if (this.onEvent) this._listeners.add(this.onEvent);

    // Forward store CRUD mutations so subscribers always receive automation_updated events
    this._unsubStore =
      typeof this.store.onEvent === "function"
        ? this.store.onEvent((ev) => {
            this._emit({
              ...ev,
              type: "automation_updated",
              ts: this.nowFn(),
            });
          })
        : () => {};
  }

  addListener(fn) {
    if (typeof fn !== "function") return () => {};
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit(event) {
    for (const fn of this._listeners) {
      try {
        fn(event);
      } catch (err) {
        this.logger?.warn?.(`[automation-runner] event listener error: ${err.message}`);
      }
    }
  }

  start({ immediateTick = false } = {}) {
    if (this._started) return;
    this._started = true;
    this._timer = setInterval(() => {
      void this.tick().catch((err) => {
        this.logger?.warn?.(`[automation-runner] tick error: ${err.message}`);
      });
    }, this.tickIntervalMs);
    if (typeof this._timer.unref === "function") {
      this._timer.unref();
    }
    if (immediateTick) {
      void this.tick().catch((err) => {
        this.logger?.warn?.(`[automation-runner] initial tick error: ${err.message}`);
      });
    }
  }

  stop() {
    this._started = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  destroy() {
    this.stop();
    if (typeof this._unsubStore === "function") {
      this._unsubStore();
      this._unsubStore = null;
    }
    this._listeners.clear();
  }

  isStarted() {
    return this._started;
  }

  isTaskRunning(taskId) {
    return this._runningTasks.has(String(taskId || "").trim());
  }

  getRunningTaskIds() {
    return Array.from(this._runningTasks.keys());
  }

  getStatus() {
    return {
      started: this._started,
      tickIntervalMs: this.tickIntervalMs,
      runningTaskIds: this.getRunningTaskIds(),
      activeCount: typeof this.store.getActiveCount === "function" ? this.store.getActiveCount() : 0,
    };
  }

  async waitForIdle() {
    const pending = Array.from(this._runningTasks.values())
      .map((entry) => entry.promise)
      .filter(Boolean);
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }

  async tick(nowOverride = null) {
    const now = nowOverride !== null && nowOverride !== undefined ? Number(nowOverride) : this.nowFn();
    const tasks = this.store.list();
    const triggered = [];

    for (const task of tasks) {
      if (!task.enabled) continue;
      if (!task.nextRunAt || task.nextRunAt > now) continue;
      if (this._runningTasks.has(task.id)) continue;

      const p = this._runTaskLocked(task.id, { trigger: "schedule", startedAt: now });
      triggered.push(p);
    }

    if (triggered.length === 0) return [];
    return Promise.all(triggered);
  }

  async runNow(id, { trigger = "manual" } = {}) {
    const key = String(id || "").trim();
    const task = this.store.get(key);
    if (!task) {
      const err = new Error(`定时任务不存在: ${key}`);
      err.statusCode = 404;
      throw err;
    }
    return this._runTaskLocked(key, { trigger, startedAt: this.nowFn() });
  }

  _runTaskLocked(taskId, { trigger = "schedule", startedAt = this.nowFn() } = {}) {
    const key = String(taskId || "").trim();
    const active = this._runningTasks.get(key);
    if (active) {
      return Promise.resolve({
        skipped: true,
        reason: "already_running",
        taskId: key,
        runId: active.runId,
      });
    }

    // Acquire lock synchronously BEFORE any await to guarantee strict non-reentrancy
    const lockEntry = { runId: "", startedAt, promise: null };
    this._runningTasks.set(key, lockEntry);

    const promise = (async () => {
      let runRecord = null;
      let taskSnapshot = null;

      try {
        const started = this.store.recordRunStart(key, { trigger, startedAt });
        runRecord = started.run;
        taskSnapshot = started.task;
        lockEntry.runId = runRecord.id;

        this._emit({
          type: "automation_run_started",
          taskId: key,
          task: taskSnapshot,
          run: runRecord,
          ts: startedAt,
        });
        this._emit({
          type: "automation_updated",
          action: "run_started",
          taskId: key,
          task: taskSnapshot,
          activeCount: this.store.getActiveCount(),
          ts: startedAt,
        });

        const rawResult = await this.executeTask(taskSnapshot, {
          run: runRecord,
          trigger,
        });

        const finishedAt = Math.max(startedAt, this.nowFn());
        let chatId = "";
        let summary = "";
        let status = "success";
        let errorMsg = "";

        if (typeof rawResult === "string") {
          summary = rawResult;
        } else if (rawResult && typeof rawResult === "object") {
          chatId = String(rawResult.chatId || "").trim();
          summary = String(rawResult.summary ?? rawResult.output ?? rawResult.text ?? "").trim();
          if (rawResult.ok === false || rawResult.status === "error") {
            status = "error";
            errorMsg = String(rawResult.error || "执行失败");
          }
        }

        const finished = this.store.recordRunFinish(runRecord.id, {
          status,
          finishedAt,
          chatId,
          summary,
          error: errorMsg,
        });

        this._runningTasks.delete(key);

        this._emit({
          type: "automation_run_finished",
          taskId: key,
          task: finished.task,
          run: finished.run,
          ok: status === "success",
          ts: finishedAt,
        });
        this._emit({
          type: "automation_updated",
          action: "run_finished",
          taskId: key,
          task: finished.task,
          activeCount: this.store.getActiveCount(),
          ts: finishedAt,
        });

        return {
          skipped: false,
          ok: status === "success",
          taskId: key,
          task: finished.task,
          run: finished.run,
        };
      } catch (err) {
        const finishedAt = Math.max(startedAt, this.nowFn());
        const errMsg = err?.message ? String(err.message) : String(err || "未知执行错误");
        this.logger?.warn?.(`[automation-runner] task ${key} failed: ${errMsg}`);

        let finished = { task: this.store.get(key), run: runRecord };
        if (runRecord?.id) {
          try {
            finished = this.store.recordRunFinish(runRecord.id, {
              status: "error",
              finishedAt,
              error: errMsg,
            });
          } catch (persistErr) {
            this.logger?.warn?.(
              `[automation-runner] failed to persist error run ${runRecord.id}: ${persistErr.message}`,
            );
          }
        }

        this._runningTasks.delete(key);

        this._emit({
          type: "automation_run_finished",
          taskId: key,
          task: finished.task,
          run: finished.run,
          ok: false,
          error: errMsg,
          ts: finishedAt,
        });
        this._emit({
          type: "automation_updated",
          action: "run_finished",
          taskId: key,
          task: finished.task,
          activeCount: this.store.getActiveCount(),
          ts: finishedAt,
        });

        return {
          skipped: false,
          ok: false,
          taskId: key,
          task: finished.task,
          run: finished.run,
          error: errMsg,
        };
      }
    })();

    lockEntry.promise = promise;
    return promise;
  }
}
