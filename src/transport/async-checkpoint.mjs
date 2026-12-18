/**
 * Asynchronous Non-Blocking Pre-Turn Checkpoint Scheduler.
 *
 * Eliminates pre-turn git snapshot latency from the critical LLM dispatch path:
 * - `schedulePreTurnSnapshot()` returns synchronously in <1ms (zero sync I/O).
 * - Deduplicated async `git status --porcelain` probe with 1000ms per-cwd TTL cache.
 * - Zero-overhead skip for readonly/trivial turns (`skip: true`) or clean working trees.
 * - Supports `waitPending(chatId, memberId, timeoutMs)` for immediate rewind safety,
 *   plus `cancel()`, `dispose()`, and `getStats()`.
 *
 * Zero external dependencies — pure Node 22 ESM.
 */

import { execFile } from "node:child_process";
import path from "node:path";

export const DEFAULT_DIRTY_CACHE_TTL_MS = 1000;
export const DEFAULT_GIT_STATUS_TIMEOUT_MS = 5000;
export const DEFAULT_WAIT_PENDING_TIMEOUT_MS = 10_000;
const MAX_DIRTY_CACHE_ENTRIES = 256;

function defaultRunGitStatusPorcelain(cwd, { timeoutMs = DEFAULT_GIT_STATUS_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["status", "--porcelain"],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout) => {
        if (err) {
          // Non-git directory, missing cwd, or git failure -> treat as non-git / non-dirty
          resolve({ isGitRepo: false, dirty: false, errorCode: err.code || "GIT_ERROR" });
          return;
        }
        const output = String(stdout || "").trim();
        resolve({ isGitRepo: true, dirty: output.length > 0 });
      },
    );
  });
}

function normalizeCwdKey(cwd) {
  const clean = String(cwd || "").trim();
  if (!clean) return "";
  return path.resolve(clean);
}

export class AsyncCheckpointScheduler {
  constructor({
    dirtyCacheTtlMs = DEFAULT_DIRTY_CACHE_TTL_MS,
    skipWhenClean = true,
    gitTimeoutMs = DEFAULT_GIT_STATUS_TIMEOUT_MS,
    gitStatusRunner = null,
    nowFn = () => Date.now(),
    hrtimeMsFn = () => performance.now(),
    logger = null,
  } = {}) {
    const ttl = Number(dirtyCacheTtlMs);
    this.dirtyCacheTtlMs = Number.isFinite(ttl) && ttl >= 0 ? ttl : DEFAULT_DIRTY_CACHE_TTL_MS;
    this.skipWhenClean = Boolean(skipWhenClean);

    const gTimeout = Number(gitTimeoutMs);
    this.gitTimeoutMs = Number.isFinite(gTimeout) && gTimeout > 0 ? gTimeout : DEFAULT_GIT_STATUS_TIMEOUT_MS;

    this._gitStatusRunner =
      typeof gitStatusRunner === "function" ? gitStatusRunner : defaultRunGitStatusPorcelain;
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();
    this._hrtimeMs = typeof hrtimeMsFn === "function" ? hrtimeMsFn : () => performance.now();
    this._logger = logger;

    this._seq = 0;
    this._disposed = false;
    this._pending = new Map(); // token -> PendingTask
    this._dirtyCache = new Map(); // normCwd -> { isGitRepo, dirty, checkedAt }
    this._inFlightProbes = new Map(); // normCwd -> Promise<{ isGitRepo, dirty }>

    this._stats = {
      scheduled: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      skippedExplicit: 0,
      skippedClean: 0,
      skippedNonGit: 0,
      dirtyProbeRuns: 0,
      dirtyCacheHits: 0,
      totalSnapshotMs: 0,
      maxScheduleOverheadMs: 0,
    };
  }

  _nextToken() {
    this._seq += 1;
    return `cp_sched_${this._now()}_${this._seq}`;
  }

  _getFreshDirtyCache(normCwd) {
    if (!normCwd || this.dirtyCacheTtlMs <= 0) return null;
    const entry = this._dirtyCache.get(normCwd);
    if (!entry) return null;
    if (this._now() - entry.checkedAt < this.dirtyCacheTtlMs) {
      return entry;
    }
    this._dirtyCache.delete(normCwd);
    return null;
  }

  _setDirtyCache(normCwd, result) {
    if (!normCwd || this.dirtyCacheTtlMs <= 0) return;
    if (this._dirtyCache.size >= MAX_DIRTY_CACHE_ENTRIES) {
      const now = this._now();
      for (const [key, val] of this._dirtyCache.entries()) {
        if (now - val.checkedAt >= this.dirtyCacheTtlMs) {
          this._dirtyCache.delete(key);
        }
      }
      if (this._dirtyCache.size >= MAX_DIRTY_CACHE_ENTRIES) {
        const firstKey = this._dirtyCache.keys().next().value;
        if (firstKey !== undefined) this._dirtyCache.delete(firstKey);
      }
    }
    this._dirtyCache.set(normCwd, {
      isGitRepo: Boolean(result?.isGitRepo),
      dirty: Boolean(result?.dirty),
      checkedAt: this._now(),
    });
  }

  /**
   * Async lightweight dirty working-tree probe using `git status --porcelain`
   * with per-cwd TTL cache and in-flight deduplication.
   */
  async probeDirtyStatus(cwd, { bypassCache = false } = {}) {
    const normCwd = normalizeCwdKey(cwd);
    if (!normCwd) return { isGitRepo: false, dirty: false, cached: false };

    if (!bypassCache) {
      const cached = this._getFreshDirtyCache(normCwd);
      if (cached) {
        this._stats.dirtyCacheHits++;
        return { isGitRepo: cached.isGitRepo, dirty: cached.dirty, cached: true };
      }
      const inFlight = this._inFlightProbes.get(normCwd);
      if (inFlight) {
        this._stats.dirtyCacheHits++;
        const res = await inFlight;
        return { isGitRepo: res.isGitRepo, dirty: res.dirty, cached: true };
      }
    }

    this._stats.dirtyProbeRuns++;
    const probePromise = Promise.resolve()
      .then(() => this._gitStatusRunner(normCwd, { timeoutMs: this.gitTimeoutMs }))
      .then((res) => {
        const normalized = {
          isGitRepo: Boolean(res?.isGitRepo),
          dirty: Boolean(res?.dirty),
        };
        this._setDirtyCache(normCwd, normalized);
        return normalized;
      })
      .catch(() => ({ isGitRepo: false, dirty: false }))
      .finally(() => {
        if (this._inFlightProbes.get(normCwd) === probePromise) {
          this._inFlightProbes.delete(normCwd);
        }
      });

    if (!bypassCache) {
      this._inFlightProbes.set(normCwd, probePromise);
    }

    const result = await probePromise;
    return { ...result, cached: false };
  }

  invalidateDirtyCache(cwd = null) {
    if (cwd === null || cwd === undefined || cwd === "") {
      this._dirtyCache.clear();
      return;
    }
    const normCwd = normalizeCwdKey(cwd);
    if (normCwd) this._dirtyCache.delete(normCwd);
  }

  _recordOverhead(startHr) {
    const elapsed = Math.max(0, this._hrtimeMs() - startHr);
    if (elapsed > this._stats.maxScheduleOverheadMs) {
      this._stats.maxScheduleOverheadMs = Math.round(elapsed * 1000) / 1000;
    }
  }

  /**
   * Schedule a pre-turn code snapshot without blocking the caller's LLM dispatch path.
   * Always returns synchronously (<1ms) with `{ scheduled, skipped, token, promise }`.
   */
  schedulePreTurnSnapshot({
    chatId = "",
    memberId = "",
    cwd = "",
    skip = false,
    skipWhenClean = undefined,
    bypassDirtyCache = false,
    createSnapshotFn,
    onCompleted,
    onError,
  } = {}) {
    const startHr = this._hrtimeMs();
    const cleanChatId = String(chatId || "").trim();
    const cleanMemberId = String(memberId || "").trim();
    const token = this._nextToken();

    if (this._disposed) {
      this._recordOverhead(startHr);
      return {
        scheduled: false,
        skipped: true,
        token,
        reason: "disposed",
        promise: Promise.resolve({ skipped: true, completed: false, reason: "disposed", checkpoint: null, token }),
      };
    }

    if (skip) {
      this._stats.skippedExplicit++;
      this._recordOverhead(startHr);
      return {
        scheduled: false,
        skipped: true,
        token,
        reason: "explicit_skip",
        promise: Promise.resolve({
          skipped: true,
          completed: false,
          reason: "explicit_skip",
          checkpoint: null,
          token,
        }),
      };
    }

    if (typeof createSnapshotFn !== "function") {
      this._stats.skippedExplicit++;
      this._recordOverhead(startHr);
      return {
        scheduled: false,
        skipped: true,
        token,
        reason: "missing_snapshot_fn",
        promise: Promise.resolve({
          skipped: true,
          completed: false,
          reason: "missing_snapshot_fn",
          checkpoint: null,
          token,
        }),
      };
    }

    const normCwd = normalizeCwdKey(cwd);
    if (!normCwd) {
      this._stats.skippedNonGit++;
      this._recordOverhead(startHr);
      return {
        scheduled: false,
        skipped: true,
        token,
        reason: "missing_cwd",
        promise: Promise.resolve({ skipped: true, completed: false, reason: "missing_cwd", checkpoint: null, token }),
      };
    }

    const effectiveSkipWhenClean =
      skipWhenClean === undefined ? this.skipWhenClean : Boolean(skipWhenClean);

    // Zero-overhead synchronous fast path if warm cache already confirms clean / non-git repo
    if (effectiveSkipWhenClean && !bypassDirtyCache) {
      const cached = this._getFreshDirtyCache(normCwd);
      if (cached && (!cached.isGitRepo || !cached.dirty)) {
        this._stats.dirtyCacheHits++;
        const reason = cached.isGitRepo ? "clean_working_tree_cached" : "not_git_repo_cached";
        if (cached.isGitRepo) this._stats.skippedClean++;
        else this._stats.skippedNonGit++;
        this._recordOverhead(startHr);
        return {
          scheduled: false,
          skipped: true,
          token,
          reason,
          promise: Promise.resolve({ skipped: true, completed: false, reason, checkpoint: null, token }),
        };
      }
    }

    const task = {
      token,
      chatId: cleanChatId,
      memberId: cleanMemberId,
      cwd: normCwd,
      startedAt: this._now(),
      cancelled: false,
      promise: null,
    };

    this._stats.scheduled++;
    this._pending.set(token, task);

    // Defer execution via microtask so synchronous throws or work inside createSnapshotFn
    // can NEVER block or throw out of schedulePreTurnSnapshot().
    const promise = Promise.resolve()
      .then(async () => {
        if (task.cancelled || this._disposed) {
          return { skipped: true, completed: false, cancelled: true, reason: "cancelled", checkpoint: null, token };
        }

        let probe = null;
        if (effectiveSkipWhenClean) {
          probe = await this.probeDirtyStatus(normCwd, { bypassCache: bypassDirtyCache });
          if (task.cancelled || this._disposed) {
            return { skipped: true, completed: false, cancelled: true, reason: "cancelled", checkpoint: null, token };
          }
          if (!probe.isGitRepo) {
            this._stats.skippedNonGit++;
            return { skipped: true, completed: false, reason: "not_git_repo", checkpoint: null, token };
          }
          if (!probe.dirty) {
            this._stats.skippedClean++;
            return { skipped: true, completed: false, reason: "clean_working_tree", checkpoint: null, token };
          }
        }

        const snapStartHr = this._hrtimeMs();
        const cp = await createSnapshotFn({
          chatId: cleanChatId,
          memberId: cleanMemberId,
          cwd: normCwd,
          token,
          dirty: probe ? probe.dirty : undefined,
        });
        const durationMs = Math.max(0, Math.round((this._hrtimeMs() - snapStartHr) * 100) / 100);

        if (task.cancelled || this._disposed) {
          return { skipped: true, completed: false, cancelled: true, reason: "cancelled", checkpoint: null, token };
        }

        this._stats.completed++;
        this._stats.totalSnapshotMs += durationMs;

        if (typeof onCompleted === "function") {
          try {
            await onCompleted(cp, { chatId: cleanChatId, memberId: cleanMemberId, token, durationMs });
          } catch (cbErr) {
            this._logger?.warn?.(`[async-checkpoint] onCompleted callback error (${token}): ${cbErr?.message || cbErr}`);
          }
        }

        return { skipped: false, completed: true, checkpoint: cp ?? null, durationMs, token };
      })
      .catch(async (err) => {
        if (task.cancelled || this._disposed) {
          return { skipped: true, completed: false, cancelled: true, reason: "cancelled", checkpoint: null, token };
        }
        this._stats.failed++;
        if (typeof onError === "function") {
          try {
            await onError(err, { chatId: cleanChatId, memberId: cleanMemberId, token });
          } catch (cbErr) {
            this._logger?.warn?.(`[async-checkpoint] onError callback error (${token}): ${cbErr?.message || cbErr}`);
          }
        } else {
          this._logger?.warn?.(`[async-checkpoint] snapshot failed (${cleanChatId}/${cleanMemberId}): ${err?.message || err}`);
        }
        return { skipped: false, completed: false, error: err, checkpoint: null, token };
      })
      .finally(() => {
        this._pending.delete(token);
      });

    task.promise = promise;
    this._recordOverhead(startHr);

    return {
      scheduled: true,
      skipped: false,
      token,
      promise,
    };
  }

  /**
   * Wait for any in-flight snapshots matching `(chatId, memberId)` to settle before performing
   * sensitive operations such as immediate code rewind.
   */
  async waitPending(chatId = "", memberId = "", timeoutMs = DEFAULT_WAIT_PENDING_TIMEOUT_MS) {
    const cleanChatId = String(chatId || "").trim();
    const cleanMemberId = String(memberId || "").trim();

    const matching = [];
    for (const task of this._pending.values()) {
      if (cleanChatId && task.chatId !== cleanChatId) continue;
      if (cleanMemberId && task.memberId !== cleanMemberId) continue;
      matching.push(task);
    }

    if (matching.length === 0) {
      return { waited: 0, timedOut: false, results: [] };
    }

    const promises = matching.map((t) => t.promise);
    const waitMs = Number(timeoutMs);
    if (!Number.isFinite(waitMs) || waitMs < 0) {
      const results = await Promise.all(promises);
      return { waited: matching.length, timedOut: false, results };
    }

    let timer = null;
    const timeoutToken = Symbol("waitPendingTimeout");
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(timeoutToken), waitMs);
      timer.unref?.();
    });

    try {
      const outcome = await Promise.race([Promise.all(promises), timeoutPromise]);
      if (outcome === timeoutToken) {
        return { waited: matching.length, timedOut: true, results: [] };
      }
      return { waited: matching.length, timedOut: false, results: outcome };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Cancel pending background snapshot(s).
   * Supports:
   * - `cancel(token)`
   * - `cancel(chatId, memberId)`
   * - `cancel({ token, chatId, memberId })`
   * Returns number of cancelled pending tasks.
   */
  cancel(tokenOrFilter, maybeMemberId = undefined) {
    if (tokenOrFilter === undefined || tokenOrFilter === null) return 0;

    let targetToken = "";
    let targetChatId = "";
    let targetMemberId = "";

    if (typeof tokenOrFilter === "string") {
      if (maybeMemberId !== undefined) {
        targetChatId = tokenOrFilter.trim();
        targetMemberId = String(maybeMemberId || "").trim();
      } else if (this._pending.has(tokenOrFilter)) {
        targetToken = tokenOrFilter;
      } else {
        targetChatId = tokenOrFilter.trim();
      }
    } else if (typeof tokenOrFilter === "object") {
      targetToken = String(tokenOrFilter.token || "").trim();
      targetChatId = String(tokenOrFilter.chatId || "").trim();
      targetMemberId = String(tokenOrFilter.memberId || "").trim();
    }

    if (targetToken) {
      const task = this._pending.get(targetToken);
      if (!task || task.cancelled) return 0;
      task.cancelled = true;
      this._pending.delete(targetToken);
      this._stats.cancelled++;
      return 1;
    }

    if (!targetChatId && !targetMemberId) return 0;

    let count = 0;
    for (const [tok, task] of Array.from(this._pending.entries())) {
      if (targetChatId && task.chatId !== targetChatId) continue;
      if (targetMemberId && task.memberId !== targetMemberId) continue;
      if (!task.cancelled) {
        task.cancelled = true;
        this._pending.delete(tok);
        this._stats.cancelled++;
        count++;
      }
    }
    return count;
  }

  getStats() {
    const avgSnapshotMs =
      this._stats.completed > 0
        ? Math.round((this._stats.totalSnapshotMs / this._stats.completed) * 100) / 100
        : 0;

    return {
      scheduled: this._stats.scheduled,
      completed: this._stats.completed,
      failed: this._stats.failed,
      cancelled: this._stats.cancelled,
      skippedExplicit: this._stats.skippedExplicit,
      skippedClean: this._stats.skippedClean,
      skippedNonGit: this._stats.skippedNonGit,
      pendingCount: this._pending.size,
      dirtyProbeRuns: this._stats.dirtyProbeRuns,
      dirtyCacheHits: this._stats.dirtyCacheHits,
      dirtyCacheSize: this._dirtyCache.size,
      avgSnapshotMs,
      maxScheduleOverheadMs: this._stats.maxScheduleOverheadMs,
      disposed: this._disposed,
    };
  }

  dispose() {
    this._disposed = true;
    for (const [tok, task] of Array.from(this._pending.entries())) {
      if (!task.cancelled) {
        task.cancelled = true;
        this._stats.cancelled++;
      }
      this._pending.delete(tok);
    }
    this._dirtyCache.clear();
    this._inFlightProbes.clear();
  }
}
