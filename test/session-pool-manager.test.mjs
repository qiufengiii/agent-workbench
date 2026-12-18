import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionPoolManager, buildProfileKey } from "../src/runtime/session-pool-manager.mjs";
import { ClaudeStreamSession } from "../src/runtime/claude-stream-session.mjs";
import { CodexStreamSession } from "../src/runtime/codex-stream-session.mjs";

function createFakeSession({ provider = "agy", ready = true, supportsPersistent = true, conversationId = "" } = {}) {
  let exitResolve;
  const exitPromise = new Promise((resolve) => {
    exitResolve = resolve;
  });
  const sess = {
    provider,
    alive: true,
    ready,
    used: false,
    hasPendingTurn: false,
    conversationId,
    turnCount: 0,
    supportsPersistent,
    _closedByCaller: false,
    closeCalls: 0,
    readyPromise: Promise.resolve(),
    _exitPromise: exitPromise,
    close() {
      this.closeCalls += 1;
      this._closedByCaller = true;
      this.alive = false;
      exitResolve?.();
    },
    async closeAndWait() {
      this.close();
      await exitPromise;
    },
    simulateCrash() {
      this.alive = false;
      exitResolve?.();
    },
  };
  return sess;
}

function makeMockScript(t, scriptBody, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pool-mgr-test-"));
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, scriptBody, "utf8");
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  });
  return scriptPath;
}

test("buildProfileKey produces canonical, order-independent, collision-free profile keys", () => {
  const k1 = buildProfileKey({
    provider: "Claude",
    cwd: "/tmp/project/",
    model: "claude-sonnet-4-5",
    effort: "HIGH",
    permissionMode: "SAFE_AUTO",
    addDirs: ["/tmp/b/", "/tmp/a", "/tmp/b"],
    bin: "/usr/local/bin/claude",
  });
  const k2 = buildProfileKey({
    provider: "claude",
    cwd: "/tmp/project",
    model: "claude-sonnet-4-5",
    effort: "high",
    permissionMode: "safe_auto",
    addDirs: ["/tmp/a", "/tmp/b"],
    bin: "/usr/local/bin/claude",
  });
  assert.equal(k1, k2);

  const kDiffModel = buildProfileKey({
    provider: "claude",
    cwd: "/tmp/project",
    model: "claude-opus-4-1",
    effort: "high",
    permissionMode: "safe_auto",
    addDirs: ["/tmp/a", "/tmp/b"],
    bin: "/usr/local/bin/claude",
  });
  assert.notEqual(k1, kDiffModel);
});

test("SessionPoolManager achieves <5ms standby & warm hits, isolates by (provider, conversationId, profileKey), and reports accurate stats", async (t) => {
  let spawnCount = 0;
  const pool = new SessionPoolManager({
    maxWarmSessions: 4,
    maxStandbyPerProfile: 2,
    maxTotalProcesses: 8,
    sweepIntervalMs: 0,
    defaultFactory: ({ provider }) => {
      spawnCount += 1;
      return createFakeSession({ provider, ready: true });
    },
  });
  t.after(() => pool.shutdown());

  const profileA = { provider: "claude", cwd: "/tmp/ws-a", model: "sonnet", permissionMode: "safe_auto" };
  const profileB = { provider: "claude", cwd: "/tmp/ws-a", model: "opus", permissionMode: "safe_auto" };

  // Hint background prewarm for profileA
  const hintRes = await pool.hintWarmProfile(profileA, { count: 1 });
  assert.equal(hintRes.spawned, 1);
  assert.equal(spawnCount, 1);

  // 1. New conversation hits standby in <5ms
  const acq1 = await pool.acquire({ provider: "claude", profile: profileA });
  assert.equal(acq1.hitType, "standby");
  assert.ok(acq1.acquireMs < 5, `expected standby acquireMs < 5ms, got ${acq1.acquireMs}`);
  assert.equal(spawnCount, 1);

  // Simulate turn completion and release back to warm LRU pool
  acq1.session.used = true;
  acq1.session.conversationId = "conv-100";
  const rel1 = pool.release(acq1.session, {
    conversationId: "conv-100",
    profileKey: acq1.profileKey,
    reusable: true,
  });
  assert.equal(rel1.pooled, true);
  assert.equal(rel1.pool, "warm");

  // 2. Resume SAME (provider, conversationId, profileKey) -> warm hit in <5ms!
  const acq2 = await pool.acquire({
    provider: "claude",
    profile: profileA,
    resumeConversationId: "conv-100",
  });
  assert.equal(acq2.hitType, "warm");
  assert.equal(acq2.session, acq1.session);
  assert.ok(acq2.acquireMs < 5, `expected warm acquireMs < 5ms, got ${acq2.acquireMs}`);
  assert.equal(spawnCount, 1);

  pool.release(acq2.session, { conversationId: "conv-100", profileKey: acq2.profileKey, reusable: true });

  // 3. Same conversationId but DIFFERENT profileKey (model changed) -> cold spawn (no cross-profile pollution!)
  const acq3 = await pool.acquire({
    provider: "claude",
    profile: profileB,
    resumeConversationId: "conv-100",
  });
  assert.equal(acq3.hitType, "cold");
  assert.notEqual(acq3.session, acq1.session);
  assert.equal(spawnCount, 2);

  // Release non-reusable closes immediately
  const rel3 = pool.release(acq3.session, { conversationId: "conv-100", profileKey: acq3.profileKey, reusable: false });
  assert.equal(rel3.pooled, false);
  assert.equal(acq3.session.alive, false);
  assert.equal(acq3.session.closeCalls, 1);

  const stats = pool.getStats();
  assert.equal(stats.standbyHits, 1);
  assert.equal(stats.warmHits, 1);
  assert.equal(stats.coldSpawns, 1);
  assert.equal(stats.totalAcquires, 3);
  assert.equal(stats.hitRate, Number((2 / 3).toFixed(4)));
  assert.ok(stats.savedColdStartMs > 0);
  assert.equal(stats.byProvider.claude.warmHits, 1);
  assert.equal(stats.byProvider.claude.standbyHits, 1);
  assert.equal(stats.byProvider.claude.coldSpawns, 1);
});

test("SessionPoolManager enforces LRU eviction, maxTotalProcesses cap, idle TTL, and zombie cleanup without leaking processes", async (t) => {
  let fakeNow = 1_000_000;
  const allSessions = [];
  const pool = new SessionPoolManager({
    maxWarmSessions: 2,
    maxStandbyPerProfile: 2,
    maxTotalProcesses: 3,
    warmIdleTtlMs: 10_000,
    standbyIdleTtlMs: 5_000,
    sweepIntervalMs: 0,
    nowFn: () => fakeNow,
    defaultFactory: ({ provider }) => {
      const s = createFakeSession({ provider, ready: true });
      allSessions.push(s);
      return s;
    },
  });
  t.after(() => pool.shutdown());

  const profile = { provider: "agy", cwd: "/tmp/repo", model: "gemini-2.5-pro" };

  // Create c1, c2 and place in warm pool
  const a1 = await pool.acquire({ provider: "agy", profile, resumeConversationId: "c1" });
  pool.release(a1.session, { conversationId: "c1", profileKey: a1.profileKey, reusable: true });

  const a2 = await pool.acquire({ provider: "agy", profile, resumeConversationId: "c2" });
  pool.release(a2.session, { conversationId: "c2", profileKey: a2.profileKey, reusable: true });

  // Touch c1 so c2 becomes LRU
  const a1Again = await pool.acquire({ provider: "agy", profile, resumeConversationId: "c1" });
  assert.equal(a1Again.hitType, "warm");
  pool.release(a1Again.session, { conversationId: "c1", profileKey: a1Again.profileKey, reusable: true });

  // Add c3 -> exceeds maxWarmSessions=2, MUST evict and close c2 (LRU) while keeping c1 & c3!
  const a3 = await pool.acquire({ provider: "agy", profile, resumeConversationId: "c3" });
  pool.release(a3.session, { conversationId: "c3", profileKey: a3.profileKey, reusable: true });

  assert.equal(a2.session.alive, false);
  assert.equal(a2.session.closeCalls, 1);
  assert.equal(a1.session.alive, true);
  assert.equal(a3.session.alive, true);
  assert.equal(pool.getStats().lruEvictions, 1);
  assert.equal(pool.getStats().warmCount, 2);

  // Prewarm standby up to maxTotalProcesses=3 (2 warm + 1 standby = 3)
  const burst = await pool.prewarmBurst(profile, 4);
  assert.equal(burst.spawned, 1, "must respect maxTotalProcesses=3 ceiling");
  assert.equal(pool.getStats().totalProcesses, 3);

  // Simulate zombie crash on c3 -> auto-removed immediately via _exitPromise
  a3.session.simulateCrash();
  await new Promise((r) => setImmediate(r));
  assert.equal(pool.getStats().warmCount, 1);
  assert.ok(pool.getStats().zombieCleanups >= 1);

  // Advance clock past standbyIdleTtlMs (5s) -> standby evicted, c1 still alive (<10s)
  fakeNow += 6_000;
  const sweep1 = pool.sweep();
  assert.equal(sweep1.ttlEvictions, 1);
  assert.equal(sweep1.standbyCount, 0);
  assert.equal(sweep1.warmCount, 1);

  // Advance clock past warmIdleTtlMs (10s) -> c1 evicted and closed
  fakeNow += 6_000;
  const sweep2 = pool.sweep();
  assert.equal(sweep2.ttlEvictions, 1);
  assert.equal(sweep2.warmCount, 0);
  assert.equal(a1.session.alive, false);

  // Verify every created session was closed — zero leaks!
  for (const s of allSessions) {
    assert.equal(s.alive, false);
  }
});

test("SessionPoolManager prewarmBurst spawns real Claude & Codex mock subprocesses in parallel and shuts down with zero leaks", async (t) => {
  const claudeMock = makeMockScript(
    t,
    `
    import readline from "node:readline";
    const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
    const sid = "cl_" + process.pid;
    write({ type: "system", subtype: "init", session_id: sid, model: "sonnet" });
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const reply = "echo:" + (msg.message?.content || "");
      write({ type: "stream_event", session_id: sid, event: { type: "content_block_delta", delta: { type: "text_delta", text: reply } } });
      write({ type: "result", subtype: "success", session_id: sid, result: reply });
    });
    `,
    "mock-claude-pool.mjs",
  );

  const codexMock = makeMockScript(
    t,
    `
    import readline from "node:readline";
    const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        write({ id: msg.id, result: { userAgent: "mock-codex/1.0" } });
      } else if (msg.method === "thread/start") {
        const tid = "cx_" + process.pid;
        write({ id: msg.id, result: { thread: { id: tid } } });
      } else if (msg.method === "turn/start") {
        const prompt = msg.params.input?.[0]?.text || "";
        const tid = msg.params.threadId;
        write({ id: msg.id, result: { turn: { id: "t1", status: "inProgress", items: [] } } });
        write({ method: "item/agentMessage/delta", params: { threadId: tid, turnId: "t1", itemId: "m1", delta: "codex:" + prompt } });
        write({ method: "turn/completed", params: { threadId: tid, turn: { id: "t1", status: "completed", items: [] } } });
      }
    });
    `,
    "mock-codex-pool.mjs",
  );

  const spawnedChildren = [];
  const pool = new SessionPoolManager({
    maxWarmSessions: 6,
    maxStandbyPerProfile: 2,
    maxTotalProcesses: 6,
    sweepIntervalMs: 0,
    factories: {
      claude: (opts) =>
        new ClaudeStreamSession({
          cwd: opts.cwd || os.tmpdir(),
          model: opts.model,
          spawnFn: (bin, args, spawnOpts) => {
            const c = spawn(process.execPath, [claudeMock, ...args], spawnOpts);
            spawnedChildren.push(c);
            return c;
          },
        }),
      codex: (opts) =>
        new CodexStreamSession({
          cwd: opts.cwd || os.tmpdir(),
          model: opts.model,
          transportMode: "app-server",
          spawnFn: (bin, args, spawnOpts) => {
            const c = spawn(process.execPath, [codexMock, ...args], spawnOpts);
            spawnedChildren.push(c);
            return c;
          },
        }),
    },
  });
  t.after(() => pool.shutdown({ immediate: true, waitMs: 2500 }));

  const claudeProfile = { provider: "claude", cwd: os.tmpdir(), model: "sonnet" };
  const codexProfile = { provider: "codex", cwd: os.tmpdir(), model: "gpt-5-codex" };

  // Parallel burst prewarm of 3 Claude workers + 1 Codex standby
  const [claudeBurst, codexHint] = await Promise.all([
    pool.prewarmBurst(claudeProfile, 3, { waitForReady: true }),
    pool.hintWarmProfile(codexProfile, { count: 1, waitForReady: true }),
  ]);
  assert.equal(claudeBurst.spawned, 3);
  assert.equal(claudeBurst.totalStandby, 3);
  assert.equal(codexHint.spawned, 1);
  assert.equal(spawnedChildren.length, 4);

  // All 3 Claude workers acquire standby hits in <5ms each and run turns
  const workers = await Promise.all([
    pool.acquire({ provider: "claude", profile: claudeProfile }),
    pool.acquire({ provider: "claude", profile: claudeProfile }),
    pool.acquire({ provider: "claude", profile: claudeProfile }),
  ]);
  assert.equal(new Set(workers.map((w) => w.session)).size, 3, "each concurrent acquire must receive a distinct standby session");
  for (const w of workers) {
    assert.equal(w.hitType, "standby");
    assert.ok(w.acquireMs < 5, `expected burst standby acquire <5ms, got ${w.acquireMs}`);
  }
  const replies = await Promise.all(workers.map((w, i) => w.session.sendTurn(`job-${i}`, 5000)));
  assert.deepEqual(
    replies.map((r) => r.response),
    ["echo:job-0", "echo:job-1", "echo:job-2"],
  );

  // Release worker 0 to warm pool and verify warm hit <5ms on Turn 2
  pool.release(workers[0].session, {
    conversationId: replies[0].conversationId,
    profileKey: workers[0].profileKey,
    reusable: true,
  });
  const warmAcq = await pool.acquire({
    provider: "claude",
    profile: claudeProfile,
    resumeConversationId: replies[0].conversationId,
  });
  assert.equal(warmAcq.hitType, "warm");
  assert.ok(warmAcq.acquireMs < 5, `expected warm acquire <5ms, got ${warmAcq.acquireMs}`);
  const turn2 = await warmAcq.session.sendTurn("job-0-turn2", 5000);
  assert.equal(turn2.response, "echo:job-0-turn2");
  pool.release(warmAcq.session, {
    conversationId: turn2.conversationId,
    profileKey: warmAcq.profileKey,
    reusable: true,
  });

  // Codex standby hit <5ms + real turn
  const cxAcq = await pool.acquire({ provider: "codex", profile: codexProfile });
  assert.equal(cxAcq.hitType, "standby");
  assert.ok(cxAcq.acquireMs < 5, `expected codex standby acquire <5ms, got ${cxAcq.acquireMs}`);
  const cxRes = await cxAcq.session.sendTurn("hello-codex", 5000);
  assert.equal(cxRes.response, "codex:hello-codex");
  pool.release(cxAcq.session, {
    conversationId: cxRes.conversationId,
    profileKey: cxAcq.profileKey,
    reusable: true,
  });

  // Graceful shutdown closes ALL tracked warm, standby, and checked-out subprocesses with zero leaks!
  const shut = await pool.shutdown({ immediate: true, waitMs: 2500 });
  assert.equal(shut.closedCount, 4);
  assert.equal(pool.getStats().totalProcesses, 0);
  for (const child of spawnedChildren) {
    assert.ok(
      child.exitCode !== null || child.signalCode !== null,
      `child pid=${child.pid} should have exited cleanly on shutdown`,
    );
  }
});
