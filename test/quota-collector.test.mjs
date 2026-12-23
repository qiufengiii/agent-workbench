import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  classifyWindowStatus,
  createQuotaCollector,
  parseRetryAfterMs,
  probeStatusPage,
} from "../src/usage/index.mjs";

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeTempDir(prefix = "workbench-quota-collector-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data), "utf8");
}

function makeFakeTimerEnv() {
  let seq = 1;
  const timers = new Map();
  return {
    timers,
    setTimeoutFn(fn, delay) {
      const id = seq++;
      timers.set(id, { fn, delay });
      return { id, unref() {} };
    },
    clearTimeoutFn(handle) {
      if (handle && handle.id) timers.delete(handle.id);
    },
  };
}

test("quota-collector reads Claude multi-account cachedUsageUtilization (<60s reuse) without leaking credentials", async () => {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  const claudeA = path.join(dir, "claude-primary");
  const claudeB = path.join(dir, "claude-work");
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  let clock = now;
  const fakeSecret = ["sk", "ant", "testcredentialvalue1234567890"].join("-");

  try {
    writeJson(path.join(claudeA, ".claude.json"), {
      oauthAccount: {
        emailAddress: "private@example.com",
        subscriptionType: "max",
        accessToken: fakeSecret,
        refreshToken: "rt-never-expose",
      },
      cachedUsageUtilization: {
        updatedAt: now - 20_000,
        five_hour: { utilization: 34.5, resets_at: "2026-12-23T14:00:00.000Z" },
        seven_day: { utilization: 78.2, resets_at: "2026-12-28T00:00:00.000Z" },
      },
    });
    writeJson(path.join(claudeB, ".claude.json"), {
      oauthAccount: { subscriptionType: "pro" },
      cachedUsageUtilization: {
        updatedAt: now - 10_000,
        five_hour: { utilization: 92, resets_at: "2026-12-23T15:00:00.000Z" },
      },
    });

    let readCount = 0;
    const fsOps = {
      ...fs,
      readFileSync(p, enc) {
        if (p.endsWith(".claude.json")) readCount += 1;
        return fs.readFileSync(p, enc);
      },
    };

    const collector = createQuotaCollector({
      dataDir,
      homeDir: path.join(dir, "home"),
      env: {},
      fsOps,
      nowFn: () => clock,
      autoStart: false,
    });
    collector.updatePreferences({ claudeHomes: [claudeA, claudeB], displayMode: "used" });

    const snap = await collector.refresh({ provider: "claude", occasion: "manual" });
    assert.equal(snap.displayMode, "used");
    const claude = snap.providers.find((p) => p.id === "claude");
    assert.equal(claude.status, "ok");
    assert.equal(claude.accounts.length, 2);
    assert.equal(claude.accounts[0].plan, "max");
    assert.equal(claude.accounts[0].isCurrent, true);
    assert.equal(claude.accounts[0].windows[0].usedPct, 34.5);
    assert.equal(claude.accounts[0].windows[0].remainingPct, 65.5);
    assert.equal(claude.accounts[0].windows[1].status, "warn");
    assert.equal(claude.accounts[1].windows[0].status, "danger");

    // Non-manual refresh within <60s reuses in-memory reading without re-reading disk
    const readsAfterManual = readCount;
    clock += 15_000;
    await collector.refresh({ provider: "claude", occasion: "timer" });
    assert.equal(readCount, readsAfterManual);

    // Ensure zero secrets leaked into snapshot or persisted state file
    const serializedSnap = JSON.stringify(snap);
    const serializedState = fs.readFileSync(collector.getStateFilePath(), "utf8");
    for (const blob of [serializedSnap, serializedState]) {
      assert.ok(!blob.includes(fakeSecret));
      assert.ok(!blob.includes("rt-never-expose"));
      assert.ok(!blob.includes("private@example.com"));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quota-collector reads Codex rollout rate_limits across multi-account homes and ignores auth.json", async () => {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  const codexHome = path.join(dir, ".codex");
  const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "23");
  const now = Date.parse("2026-12-23T10:00:00.000Z");

  try {
    fs.mkdirSync(sessionsDir, { recursive: true });
    writeJson(path.join(codexHome, "auth.json"), { tokens: { access_token: "super-secret-codex" } });

    const olderFile = path.join(sessionsDir, "rollout-old.jsonl");
    const newerEmptyFile = path.join(sessionsDir, "rollout-new.jsonl");
    const resetSec = Math.floor((now + 4 * HOUR_MS) / 1000);
    fs.writeFileSync(
      olderFile,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "s1" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-23T09:50:00.000Z",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "plus",
              primary: { used_percent: 45, window_minutes: 300, resets_at: resetSec },
              secondary: { used_percent: 100, window_minutes: 10080, resets_at: resetSec + DAY_MS / 1000 },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(newerEmptyFile, `${JSON.stringify({ type: "session_meta", payload: { id: "s2" } })}\n`, "utf8");
    const oldTime = new Date(now - 60_000);
    const newTime = new Date(now - 5_000);
    fs.utimesSync(olderFile, oldTime, oldTime);
    fs.utimesSync(newerEmptyFile, newTime, newTime);

    const collector = createQuotaCollector({
      dataDir,
      homeDir: dir,
      env: { CODEX_HOME: codexHome },
      nowFn: () => now,
      autoStart: false,
    });
    const snap = await collector.refresh({ provider: "codex", occasion: "manual" });
    const codex = snap.providers.find((p) => p.id === "codex");
    assert.equal(codex.status, "ok");
    assert.equal(codex.accounts.length, 1);
    assert.equal(codex.accounts[0].plan, "plus");
    assert.equal(codex.accounts[0].windows[0].window, "5h");
    assert.equal(codex.accounts[0].windows[0].usedPct, 45);
    assert.equal(codex.accounts[0].windows[0].remainingPct, 55);
    assert.equal(codex.accounts[0].windows[0].resetAt, resetSec * 1000);
    assert.equal(codex.accounts[0].windows[1].window, "7d");
    assert.equal(codex.accounts[0].windows[1].status, "exhausted");
    assert.ok(!JSON.stringify(snap).includes("super-secret-codex"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quota-collector never polls agy in background, parses manual CLI output, and manages status-line freshness/expiry", async () => {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  let clock = Date.parse("2026-12-23T10:00:00.000Z");
  let agyCalls = 0;

  try {
    const execFileFn = async (bin, args) => {
      agyCalls += 1;
      assert.equal(bin, "agy");
      assert.deepEqual(args, ["usage", "--json"]);
      return {
        stdout: JSON.stringify({
          command: {
            data: {
              plan: "ultra",
              groups: [
                {
                  id: "gemini",
                  label: "Gemini",
                  buckets: [
                    {
                      id: "gem-5h",
                      label: "5h Window",
                      window: "5h",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-23T14:00:00.000Z",
                    },
                  ],
                },
              ],
            },
          },
        }),
      };
    };

    const timers = makeFakeTimerEnv();
    const collector = createQuotaCollector({
      dataDir,
      homeDir: path.join(dir, "empty-home"),
      env: {},
      execFileFn,
      nowFn: () => clock,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      autoStart: false,
    });

    // Background refresh and notifyTurnCompleted must NEVER call agy CLI
    await collector.refresh({ provider: "agy", occasion: "timer" });
    const turnNotify = collector.notifyTurnCompleted("agy");
    assert.equal(turnNotify.scheduled, false);
    assert.equal(agyCalls, 0);
    assert.equal(collector.getSnapshot().providers.find((p) => p.id === "agy").status, "unavailable");

    // Manual refresh invokes agy CLI once even when called concurrently (single-flight)
    const [s1, s2] = await Promise.all([
      collector.refresh({ provider: "agy", occasion: "manual" }),
      collector.refresh({ provider: "agy", occasion: "manual" }),
    ]);
    assert.equal(agyCalls, 1);
    const agy = s1.providers.find((p) => p.id === "agy");
    assert.equal(s2.providers.find((p) => p.id === "agy").status, "ok");
    assert.equal(agy.status, "ok");
    assert.equal(agy.accounts[0].plan, "ultra");
    assert.equal(agy.accounts[0].windows[0].usedPct, 40);
    assert.equal(agy.accounts[0].windows[0].remainingPct, 60);

    // Status-line report: fresh within 5m, stale after 5m, rejected if >30d old
    const bad = collector.recordStatusLineReport({ ts: clock - 31 * DAY_MS, remaining_fraction: 0.5 });
    assert.equal(bad.ok, false);

    clock += MIN_MS;
    const good = collector.recordStatusLineReport({
      ts: clock,
      window: "5h",
      label: "Gemini 5h",
      remaining_fraction: 0.25,
    });
    assert.equal(good.ok, true);
    assert.equal(collector.getSnapshot().providers.find((p) => p.id === "agy").status, "ok");
    assert.equal(collector.getSnapshot().providers.find((p) => p.id === "agy").accounts[0].windows[0].usedPct, 75);

    clock += 6 * MIN_MS;
    assert.equal(collector.getSnapshot().providers.find((p) => p.id === "agy").status, "stale");

    // Reload preserves agy status-line cache
    const reloaded = createQuotaCollector({ dataDir, homeDir: path.join(dir, "empty-home"), env: {}, nowFn: () => clock, autoStart: false });
    assert.equal(reloaded.getSnapshot().providers.find((p) => p.id === "agy").status, "stale");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quota-collector enforces grace window, exponential backoff, Retry-After, burn-rate forecast, debounce, and Statuspage probe", async () => {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  const claudeHome = path.join(dir, "claude");
  const baseNow = Date.parse("2026-12-23T10:00:00.000Z");
  let clock = baseNow;
  let shouldFail = false;
  let failureError = null;
  let fetchCalls = 0;
  const timers = makeFakeTimerEnv();

  try {
    writeJson(path.join(claudeHome, ".claude.json"), {
      cachedUsageUtilization: {
        updatedAt: baseNow,
        five_hour: { utilization: 20, resets_at: "2026-12-23T15:00:00.000Z" },
      },
    });

    const fsOps = {
      ...fs,
      readFileSync(p, enc) {
        if (shouldFail && p.endsWith(".claude.json")) throw failureError || new Error("disk error Bearer secret123");
        return fs.readFileSync(p, enc);
      },
    };

    const fetchFn = async (url, opts) => {
      fetchCalls += 1;
      assert.equal(opts.redirect, "error");
      return {
        ok: true,
        status: 200,
        redirected: false,
        async json() {
          return { status: { indicator: "minor", description: "Elevated latency" } };
        },
      };
    };

    const collector = createQuotaCollector({
      dataDir,
      homeDir: path.join(dir, "home"),
      env: {},
      fsOps,
      fetchFn,
      nowFn: () => clock,
      randomFn: () => 0.5,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      autoStart: false,
    });
    collector.updatePreferences({ claudeHomes: [claudeHome], statusPageEnabled: true });

    // Sample 1 at 20%
    await collector.refresh({ provider: "claude", occasion: "manual" });
    assert.equal(fetchCalls, 1);
    assert.equal(collector.getSnapshot().providers[0].serviceStatus.indicator, "minor");

    // Advance 1h (>5m Statuspage interval) and sample 2 at 40% -> burnRatePerHour = 20%/h, exhausts in 3h (<4h until reset)
    clock = baseNow + HOUR_MS;
    writeJson(path.join(claudeHome, ".claude.json"), {
      cachedUsageUtilization: {
        updatedAt: clock,
        five_hour: { utilization: 40, resets_at: "2026-12-23T15:00:00.000Z" },
      },
    });
    await collector.refresh({ provider: "claude", occasion: "manual" });
    assert.equal(fetchCalls, 2);
    const w = collector.getSnapshot().providers[0].accounts[0].windows[0];
    assert.equal(w.burnRatePerHour, 20);
    assert.equal(w.exhaustsAt, clock + 3 * HOUR_MS);

    // Within 5m of previous Statuspage check, fetchFn must NOT be called again
    clock += 2 * MIN_MS;
    await collector.refresh({ provider: "claude", occasion: "manual" });
    assert.equal(fetchCalls, 2);

    // Post-reset burn rate segment & exhaustsAt=null when projected exhaustion exceeds resetAt
    clock += 2 * HOUR_MS;
    writeJson(path.join(claudeHome, ".claude.json"), {
      cachedUsageUtilization: {
        updatedAt: clock,
        five_hour: { utilization: 10, resets_at: new Date(clock + HOUR_MS).toISOString() },
      },
    });
    await collector.refresh({ provider: "claude", occasion: "manual" });
    clock += HOUR_MS;
    writeJson(path.join(claudeHome, ".claude.json"), {
      cachedUsageUtilization: {
        updatedAt: clock,
        five_hour: { utilization: 20, resets_at: new Date(clock + 2 * HOUR_MS).toISOString() },
      },
    });
    await collector.refresh({ provider: "claude", occasion: "manual" });
    const wReset = collector.getSnapshot().providers[0].accounts[0].windows[0];
    assert.equal(wReset.burnRatePerHour, 10);
    assert.equal(wReset.exhaustsAt, null);

    // Restore 40% reading so grace-window assertion checks the latest valid value cleanly
    clock += MIN_MS;
    writeJson(path.join(claudeHome, ".claude.json"), {
      cachedUsageUtilization: {
        updatedAt: clock,
        five_hour: { utilization: 40, resets_at: "2026-12-23T19:00:00.000Z" },
      },
    });
    await collector.refresh({ provider: "claude", occasion: "manual" });

    // Transient failure inside 10m grace window retains last valid reading & backs off 60s -> 120s -> Retry-After
    shouldFail = true;
    failureError = new Error("upstream 500 Bearer tok-should-redact");
    clock += MIN_MS;
    await collector.refresh({ provider: "claude", occasion: "manual" });
    let c = collector.getSnapshot().providers.find((p) => p.id === "claude");
    assert.equal(c.status, "stale");
    assert.equal(c.accounts[0].windows[0].usedPct, 40);
    assert.equal(c.nextReadAt - clock, 60_000);
    assert.ok(!c.notice.includes("tok-should-redact"));

    clock += MIN_MS;
    await collector.refresh({ provider: "claude", occasion: "manual" });
    c = collector.getSnapshot().providers.find((p) => p.id === "claude");
    assert.equal(c.nextReadAt - clock, 120_000);

    // Retry-After overrides shorter exponential backoff
    failureError = Object.assign(new Error("rate limited"), { headers: { "retry-after": "300" } });
    clock += MIN_MS;
    await collector.refresh({ provider: "claude", occasion: "manual" });
    c = collector.getSnapshot().providers.find((p) => p.id === "claude");
    assert.equal(c.nextReadAt - clock, 300_000);
    assert.equal(parseRetryAfterMs({ headers: { "retry-after": "12" } }), 12_000);

    // Past 10m grace window -> flips to status "error" and clears accounts
    clock += 15 * MIN_MS;
    failureError = new Error("still down");
    await collector.refresh({ provider: "claude", occasion: "manual" });
    c = collector.getSnapshot().providers.find((p) => p.id === "claude");
    assert.equal(c.status, "error");
    assert.equal(c.accounts.length, 0);

    // notifyTurnCompleted schedules 5-15s debounce (randomFn=0.5 => 10s)
    const debounced = collector.notifyTurnCompleted("codex");
    assert.equal(debounced.scheduled, true);
    assert.equal(debounced.delayMs, 10_000);

    assert.equal(classifyWindowStatus(50), "normal");
    assert.equal(classifyWindowStatus(75), "warn");
    assert.equal(classifyWindowStatus(90), "danger");
    assert.equal(classifyWindowStatus(100), "exhausted");

    collector.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quota-collector disables Statuspage by default, blocks redirects, and preserves agy grace-window error on getSnapshot", async () => {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  const claudeHome = path.join(dir, "claude-no-cache");
  let clock = Date.parse("2026-12-23T10:00:00.000Z");
  let fetchCalls = 0;
  let agyShouldFail = false;

  try {
    // Claude account exists without cachedUsageUtilization -> unavailable (distinct from signed_out)
    writeJson(path.join(claudeHome, ".claude.json"), { oauthAccount: { subscriptionType: "pro" } });

    const collector = createQuotaCollector({
      dataDir,
      homeDir: path.join(dir, "empty-home"),
      env: {},
      nowFn: () => clock,
      fetchFn: async () => {
        fetchCalls += 1;
        return { ok: true, status: 200, redirected: false, async json() { return { status: { indicator: "none" } }; } };
      },
      execFileFn: async () => {
        if (agyShouldFail) throw new Error("agy temporary failure");
        return { stdout: JSON.stringify({ command: { data: { groups: [{ id: "g", label: "G", buckets: [{ id: "b", window: "5h", remaining_fraction: 0.8 }] }] } } }) };
      },
      autoStart: false,
    });
    collector.updatePreferences({ claudeHomes: [claudeHome] });
    await collector.refresh({ provider: "claude", occasion: "manual" });
    assert.equal(fetchCalls, 0);
    assert.equal(collector.getSnapshot().providers.find((p) => p.id === "claude").status, "unavailable");

    // Redirected Statuspage response must be rejected cleanly
    const redirectedStatus = await probeStatusPage("https://status.example/api/v2/summary.json", {
      fetchFn: async () => ({ ok: true, status: 200, redirected: true, async json() { return { status: { indicator: "none" } }; } }),
    });
    assert.equal(redirectedStatus, null);

    // agy manual error within 10m grace window retains last valid reading & stale notice on getSnapshot()
    await collector.refresh({ provider: "agy", occasion: "manual" });
    agyShouldFail = true;
    clock += MIN_MS;
    await collector.refresh({ provider: "agy", occasion: "manual" });
    const agyAfterFail = collector.getSnapshot().providers.find((p) => p.id === "agy");
    assert.equal(agyAfterFail.status, "stale");
    assert.match(agyAfterFail.notice, /grace window/i);
    assert.equal(agyAfterFail.accounts[0].windows[0].usedPct, 20);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
