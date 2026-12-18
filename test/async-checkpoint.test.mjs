import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AsyncCheckpointScheduler } from "../src/transport/async-checkpoint.mjs";

function makeTempDir(prefix = "workbench-async-cp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo() {
  const dir = makeTempDir();
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# initial\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("schedulePreTurnSnapshot returns synchronously in <5ms even with slow git probe and snapshot", async () => {
  let completedCp = null;
  const scheduler = new AsyncCheckpointScheduler({
    gitStatusRunner: async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { isGitRepo: true, dirty: true };
    },
  });

  const t0 = performance.now();
  const handle = scheduler.schedulePreTurnSnapshot({
    chatId: "chat_1",
    memberId: "dev_1",
    cwd: "/tmp/fake-repo",
    createSnapshotFn: async ({ chatId, memberId, token }) => {
      await new Promise((r) => setTimeout(r, 100));
      return { id: "cp_123", chatId, memberId, token, isGitRepo: true, canRewind: true };
    },
    onCompleted: (cp) => {
      completedCp = cp;
    },
  });
  const syncElapsedMs = performance.now() - t0;

  assert.ok(syncElapsedMs < 5, `Expected non-blocking return <5ms, got ${syncElapsedMs.toFixed(3)}ms`);
  assert.equal(handle.scheduled, true);
  assert.equal(handle.skipped, false);
  assert.ok(handle.token.startsWith("cp_sched_"));
  assert.equal(completedCp, null, "onCompleted must not fire synchronously");

  const result = await handle.promise;
  assert.equal(result.completed, true);
  assert.equal(result.skipped, false);
  assert.equal(completedCp?.id, "cp_123");

  const stats = scheduler.getStats();
  assert.equal(stats.scheduled, 1);
  assert.equal(stats.completed, 1);
  assert.equal(stats.pendingCount, 0);
  assert.ok(stats.avgSnapshotMs >= 80);

  scheduler.dispose();
});

test("explicit skip=true skips without invoking git status or createSnapshotFn", async () => {
  let probeCalled = 0;
  let snapshotCalled = 0;

  const scheduler = new AsyncCheckpointScheduler({
    gitStatusRunner: async () => {
      probeCalled++;
      return { isGitRepo: true, dirty: true };
    },
  });

  const t0 = performance.now();
  const res = scheduler.schedulePreTurnSnapshot({
    chatId: "chat_ro",
    memberId: "qa_1",
    cwd: "/tmp/any",
    skip: true,
    createSnapshotFn: async () => {
      snapshotCalled++;
      return { id: "should_not_run" };
    },
  });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 5);
  assert.equal(res.scheduled, false);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, "explicit_skip");

  const outcome = await res.promise;
  assert.equal(outcome.skipped, true);
  assert.equal(probeCalled, 0);
  assert.equal(snapshotCalled, 0);
  assert.equal(scheduler.getStats().skippedExplicit, 1);

  scheduler.dispose();
});

test("real git repo: skips when clean (with 1000ms cache fast-path) and snapshots when dirty or skipWhenClean=false", async () => {
  const repoDir = initTempGitRepo();
  const nonGitDir = makeTempDir("workbench-nongit-test-");

  try {
    const scheduler = new AsyncCheckpointScheduler({
      dirtyCacheTtlMs: 1000,
      skipWhenClean: true,
    });

    let snapshotRuns = 0;
    const completed = [];
    const createSnapshotFn = async ({ cwd }) => {
      snapshotRuns++;
      return { id: `cp_${snapshotRuns}`, cwd, isGitRepo: true };
    };

    // 1) Clean repo (cold cache): probes git status asynchronously and skips snapshot
    const h1 = scheduler.schedulePreTurnSnapshot({
      chatId: "c1",
      memberId: "m1",
      cwd: repoDir,
      createSnapshotFn,
      onCompleted: (cp) => completed.push(cp),
    });
    const r1 = await h1.promise;
    assert.equal(r1.skipped, true);
    assert.equal(r1.reason, "clean_working_tree");
    assert.equal(snapshotRuns, 0);
    assert.equal(scheduler.getStats().dirtyProbeRuns, 1);

    // 2) Clean repo again within 1000ms: hits warm cache synchronously!
    const h2 = scheduler.schedulePreTurnSnapshot({
      chatId: "c1",
      memberId: "m1",
      cwd: repoDir,
      createSnapshotFn,
      onCompleted: (cp) => completed.push(cp),
    });
    assert.equal(h2.scheduled, false);
    assert.equal(h2.skipped, true);
    assert.equal(h2.reason, "clean_working_tree_cached");
    assert.equal(scheduler.getStats().dirtyProbeRuns, 1);
    assert.equal(scheduler.getStats().dirtyCacheHits, 1);

    // 3) Clean repo with per-call skipWhenClean=false -> forces snapshot
    const h3 = scheduler.schedulePreTurnSnapshot({
      chatId: "c1",
      memberId: "m1",
      cwd: repoDir,
      skipWhenClean: false,
      createSnapshotFn,
      onCompleted: (cp) => completed.push(cp),
    });
    const r3 = await h3.promise;
    assert.equal(r3.completed, true);
    assert.equal(snapshotRuns, 1);
    assert.equal(completed.length, 1);

    // 4) Dirty the repo + invalidate cache -> git status --porcelain detects dirty -> runs snapshot
    fs.writeFileSync(path.join(repoDir, "untracked.txt"), "hello dirty\n", "utf8");
    scheduler.invalidateDirtyCache(repoDir);

    const h4 = scheduler.schedulePreTurnSnapshot({
      chatId: "c1",
      memberId: "m1",
      cwd: repoDir,
      createSnapshotFn,
      onCompleted: (cp) => completed.push(cp),
    });
    const r4 = await h4.promise;
    assert.equal(r4.completed, true);
    assert.equal(snapshotRuns, 2);
    assert.equal(completed.length, 2);
    assert.equal(scheduler.getStats().dirtyProbeRuns, 2);

    // 5) Non-git directory -> skips cleanly
    const h5 = scheduler.schedulePreTurnSnapshot({
      chatId: "c1",
      memberId: "m1",
      cwd: nonGitDir,
      createSnapshotFn,
      onCompleted: (cp) => completed.push(cp),
    });
    const r5 = await h5.promise;
    assert.equal(r5.skipped, true);
    assert.equal(r5.reason, "not_git_repo");
    assert.equal(scheduler.getStats().skippedNonGit, 1);

    scheduler.dispose();
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test("dirty status cache deduplicates concurrent probes and expires strictly after 1000ms TTL", async () => {
  let fakeNow = 10_000;
  let probeCalls = 0;

  const scheduler = new AsyncCheckpointScheduler({
    dirtyCacheTtlMs: 1000,
    nowFn: () => fakeNow,
    gitStatusRunner: async () => {
      probeCalls++;
      await new Promise((r) => setTimeout(r, 20));
      return { isGitRepo: true, dirty: true };
    },
  });

  // 4 concurrent calls on the same cwd share a single in-flight probe
  const handles = [1, 2, 3, 4].map((i) =>
    scheduler.schedulePreTurnSnapshot({
      chatId: "chat_batch",
      memberId: `dev_${i}`,
      cwd: "/tmp/shared-workspace",
      createSnapshotFn: async () => ({ id: `cp_${i}` }),
    }),
  );
  await Promise.all(handles.map((h) => h.promise));
  assert.equal(probeCalls, 1);
  assert.equal(scheduler.getStats().dirtyCacheHits, 3);

  // Within 1000ms (at +500ms) -> still cached
  fakeNow += 500;
  const mid = await scheduler.probeDirtyStatus("/tmp/shared-workspace");
  assert.equal(mid.cached, true);
  assert.equal(probeCalls, 1);

  // Past 1000ms TTL (at +1001ms) -> re-probes
  fakeNow += 501;
  const expired = await scheduler.probeDirtyStatus("/tmp/shared-workspace");
  assert.equal(expired.cached, false);
  assert.equal(probeCalls, 2);

  scheduler.dispose();
});

test("waitPending waits for completion or reports timeout, and cancel/dispose/onError behave safely", async () => {
  const errors = [];
  const completed = [];

  const scheduler = new AsyncCheckpointScheduler({
    gitStatusRunner: async () => ({ isGitRepo: true, dirty: true }),
  });

  // 1) waitPending timeout followed by full completion
  const hSlow = scheduler.schedulePreTurnSnapshot({
    chatId: "chat_wait",
    memberId: "dev_1",
    cwd: "/tmp/repo-wait",
    createSnapshotFn: async () => {
      await new Promise((r) => setTimeout(r, 100));
      return { id: "cp_slow" };
    },
    onCompleted: (cp) => completed.push(cp),
  });

  const timed = await scheduler.waitPending("chat_wait", "dev_1", 20);
  assert.equal(timed.waited, 1);
  assert.equal(timed.timedOut, true);

  const finished = await scheduler.waitPending("chat_wait", "dev_1", 500);
  assert.equal(finished.waited, 1);
  assert.equal(finished.timedOut, false);
  assert.equal(finished.results[0].checkpoint.id, "cp_slow");
  assert.equal(completed.length, 1);
  await hSlow.promise;

  // 2) Cancel before snapshot resolves prevents onCompleted
  let cancelCbRan = false;
  const hCancel = scheduler.schedulePreTurnSnapshot({
    chatId: "chat_cancel",
    memberId: "dev_2",
    cwd: "/tmp/repo-cancel",
    createSnapshotFn: async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { id: "cp_cancelled" };
    },
    onCompleted: () => {
      cancelCbRan = true;
    },
  });
  assert.equal(scheduler.cancel({}), 0); // empty filter must not cancel anything
  assert.equal(scheduler.cancel(hCancel.token), 1);
  const cancelRes = await hCancel.promise;
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelCbRan, false);

  // 3) Snapshot error invokes onError without unhandled rejection
  const hErr = scheduler.schedulePreTurnSnapshot({
    chatId: "chat_err",
    memberId: "dev_3",
    cwd: "/tmp/repo-err",
    createSnapshotFn: async () => {
      throw new Error("git write-tree failed");
    },
    onError: (err) => errors.push(err.message),
  });
  const errRes = await hErr.promise;
  assert.equal(errRes.completed, false);
  assert.match(errRes.error.message, /write-tree/);
  assert.deepEqual(errors, ["git write-tree failed"]);

  // 4) dispose cancels pending and rejects new scheduling cleanly
  scheduler.dispose();
  const afterDispose = scheduler.schedulePreTurnSnapshot({
    chatId: "chat_after",
    memberId: "dev_4",
    cwd: "/tmp/repo-after",
    createSnapshotFn: async () => ({ id: "never" }),
  });
  assert.equal(afterDispose.scheduled, false);
  assert.equal(afterDispose.skipped, true);
  assert.equal(afterDispose.reason, "disposed");
});
