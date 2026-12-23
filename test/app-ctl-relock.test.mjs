import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureLockedUseRelockedBeforeStop } from "../scripts/app-ctl.mjs";

function makeTempDataDir() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-app-ctl-relock-"));
  const stateDir = path.join(dataDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const markerPath = path.join(stateDir, "locked-use-active.json");
  return {
    dataDir,
    markerPath,
    writeMarker(extra = {}) {
      fs.writeFileSync(
        markerPath,
        JSON.stringify({
          v: 1,
          active: true,
          source: "native",
          leaseId: "lease_1",
          reason: "test",
          sessionUuid: "sess-1",
          pid: 1234,
          ticketConsumed: true,
          unlockedAt: 1700000000000,
          updatedAt: 1700000000000,
          ...extra,
        }),
        "utf8",
      );
    },
    cleanup() {
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

test("ensureLockedUseRelockedBeforeStop relocks active session via server and waits for screenLocked=true", async () => {
  const env = makeTempDataDir();
  env.writeMarker();
  const requests = [];
  let statusCalls = 0;
  let fallbackCalls = 0;

  try {
    const res = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        sleepFn: async () => {},
        pollIntervalMs: 10,
        pollTimeoutMs: 500,
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
        fetchFn: async (url, init = {}) => {
          requests.push({ url, method: init.method || "GET", body: init.body || null });
          if (url.endsWith("/api/locked-use/status")) {
            statusCalls += 1;
            if (statusCalls === 1) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  status: {
                    lockedUseActive: true,
                    screenLocked: false,
                    curtainActive: true,
                    state: "active",
                  },
                }),
              };
            }
            if (statusCalls === 2) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  status: {
                    lockedUseActive: false,
                    screenLocked: false,
                    state: "relocking",
                  },
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                status: {
                  lockedUseActive: false,
                  screenLocked: true,
                  state: "locked",
                },
              }),
            };
          }
          if (url.endsWith("/api/locked-use/relock")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                relocked: true,
                status: { lockedUseActive: false, screenLocked: false, state: "relocking" },
              }),
            };
          }
          throw new Error(`unexpected url: ${url}`);
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.action, "relocked_via_server");
    assert.equal(res.relocked, true);
    assert.equal(res.fallbackUsed, false);
    assert.equal(fallbackCalls, 0);
    assert.equal(fs.existsSync(env.markerPath), false);
    const relockReq = requests.find((r) => r.url.endsWith("/api/locked-use/relock"));
    assert.ok(relockReq);
    assert.equal(relockReq.method, "POST");
    assert.deepEqual(JSON.parse(relockReq.body), { reason: "app_ctl_stop" });
    assert.equal(statusCalls, 3);
  } finally {
    env.cleanup();
  }
});

test("ensureLockedUseRelockedBeforeStop triggers fallback lock when server is unreachable and stale marker exists", async () => {
  const env = makeTempDataDir();
  env.writeMarker();
  let osLocked = false;
  let fallbackCalls = 0;

  try {
    const res = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        verifyTimeoutMs: 200,
        verifyIntervalMs: 10,
        sleepFn: async () => {},
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
        checkScreenLockedFn: () => osLocked,
        fallbackSystemLockFn: async ({ reason }) => {
          assert.equal(reason, "app_ctl_stop_fallback");
          fallbackCalls += 1;
          osLocked = true;
          return { ok: true, method: "mock_sac", screenLocked: null };
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.action, "fallback_locked");
    assert.equal(res.fallbackUsed, true);
    assert.equal(res.markerCleared, true);
    assert.equal(fallbackCalls, 1);
    assert.equal(fs.existsSync(env.markerPath), false);
  } finally {
    env.cleanup();
  }
});

test("ensureLockedUseRelockedBeforeStop clears stale marker silently when OS is already locked", async () => {
  const env = makeTempDataDir();
  env.writeMarker();
  let fallbackCalls = 0;

  try {
    const res = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
        checkScreenLockedFn: () => true,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.action, "already_locked_cleared");
    assert.equal(res.fallbackUsed, false);
    assert.equal(fallbackCalls, 0);
    assert.equal(fs.existsSync(env.markerPath), false);
  } finally {
    env.cleanup();
  }
});

test("ensureLockedUseRelockedBeforeStop preserves marker when fallback lock fails verification after poll timeout", async () => {
  const env = makeTempDataDir();
  env.writeMarker();
  let fallbackCalls = 0;

  try {
    const res = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        pollTimeoutMs: 50,
        pollIntervalMs: 10,
        verifyTimeoutMs: 40,
        verifyIntervalMs: 10,
        sleepFn: async () => {},
        fetchFn: async (url) => {
          if (url.endsWith("/api/locked-use/status")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                status: { lockedUseActive: true, screenLocked: false, state: "active" },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, status: { lockedUseActive: true, screenLocked: false } }),
          };
        },
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: false, method: "mock", screenLocked: false, error: "not locked" };
        },
      },
    );

    assert.equal(res.ok, false);
    assert.equal(res.action, "fallback_unconfirmed");
    assert.equal(fallbackCalls, 1);
    assert.equal(fs.existsSync(env.markerPath), true);
  } finally {
    env.cleanup();
  }
});

test("ensureLockedUseRelockedBeforeStop is an immediate noop when inactive and no marker exists", async () => {
  const env = makeTempDataDir();
  const calls = [];
  let fallbackCalls = 0;

  try {
    const res = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        fetchFn: async (url, init = {}) => {
          calls.push({ url, method: init.method || "GET" });
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              status: {
                lockedUseActive: false,
                curtainActive: false,
                screenLocked: false,
                state: "idle",
              },
            }),
          };
        },
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.action, "noop");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.equal(fallbackCalls, 0);
  } finally {
    env.cleanup();
  }
});

test("ensureLockedUseRelockedBeforeStop skips fallback lock on non-darwin when unmocked and preserves marker", async () => {
  const env = makeTempDataDir();
  env.writeMarker();

  try {
    const res = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "linux",
        logger: makeSilentLogger(),
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );

    assert.equal(res.ok, false);
    assert.equal(res.action, "fallback_unsupported_platform");
    assert.equal(fs.existsSync(env.markerPath), true);
  } finally {
    env.cleanup();
  }
});

test("ensureLockedUseRelockedBeforeStop skips locking and clears stale marker when sessionUuid differs (unless runtime is active)", async () => {
  const env = makeTempDataDir();
  let fallbackCalls = 0;
  let relockPosts = 0;

  try {
    // 1. Server unreachable + mismatched sessionUuid -> clears old marker, zero fallback lock
    env.writeMarker({ sessionUuid: "sess-old-boot" });
    const offlineMismatch = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        getSessionUuidFn: () => "sess-new-boot",
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );
    assert.equal(offlineMismatch.ok, true);
    assert.equal(offlineMismatch.action, "cleared_different_session");
    assert.equal(offlineMismatch.differentSession, true);
    assert.equal(offlineMismatch.fallbackUsed, false);
    assert.equal(fallbackCalls, 0);
    assert.equal(fs.existsSync(env.markerPath), false);

    // 2. Server reachable with only persistedMarkerActive=true (runtime idle) + mismatch -> skips POST relock & clears marker
    env.writeMarker({ sessionUuid: "sess-old-boot" });
    const onlineStaleMismatch = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        getSessionUuidFn: () => "sess-new-boot",
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
        fetchFn: async (url) => {
          if (url.endsWith("/api/locked-use/relock")) relockPosts += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              status: {
                lockedUseActive: false,
                curtainActive: false,
                state: "idle",
                activeLeaseCount: 0,
                persistedMarkerActive: true,
              },
            }),
          };
        },
      },
    );
    assert.equal(onlineStaleMismatch.ok, true);
    assert.equal(onlineStaleMismatch.action, "cleared_different_session");
    assert.equal(onlineStaleMismatch.differentSession, true);
    assert.equal(relockPosts, 0);
    assert.equal(fallbackCalls, 0);
    assert.equal(fs.existsSync(env.markerPath), false);

    // 3. Server unreachable + same sessionUuid -> locks normally via fallback
    env.writeMarker({ sessionUuid: "sess-same" });
    const sameUuid = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        getSessionUuidFn: () => "sess-same",
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );
    assert.equal(sameUuid.ok, true);
    assert.equal(sameUuid.action, "fallback_locked");
    assert.equal(fallbackCalls, 1);
    assert.equal(fs.existsSync(env.markerPath), false);

    // 4. Server unreachable + empty marker sessionUuid -> locks normally via fallback
    env.writeMarker({ sessionUuid: "" });
    const emptyUuid = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        getSessionUuidFn: () => "sess-new-boot",
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
        fetchFn: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );
    assert.equal(emptyUuid.ok, true);
    assert.equal(emptyUuid.action, "fallback_locked");
    assert.equal(fallbackCalls, 2);
    assert.equal(fs.existsSync(env.markerPath), false);

    // 5. Server reachable + lockedUseActive=true with mismatched marker sessionUuid -> MUST relock, never skip
    env.writeMarker({ sessionUuid: "sess-old-boot" });
    const activeMismatch = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        getSessionUuidFn: () => "sess-new-boot",
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
        fetchFn: async (url) => {
          if (url.endsWith("/api/locked-use/relock")) {
            relockPosts += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                relocked: true,
                status: { lockedUseActive: false, screenLocked: true, state: "locked" },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              status: { lockedUseActive: true, screenLocked: false, state: "active" },
            }),
          };
        },
      },
    );
    assert.equal(activeMismatch.ok, true);
    assert.equal(activeMismatch.action, "relocked_via_server");
    assert.equal(relockPosts, 1);
    assert.equal(fallbackCalls, 2);
    assert.equal(fs.existsSync(env.markerPath), false);

    // 6. QA P1 regression: POST /api/locked-use/relock returns cleared_different_session -> MUST short-circuit without polling or fallback!
    env.writeMarker({ sessionUuid: "sess-old-boot" });
    let pollAfterRelock = 0;
    const serverClearedDifferent = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        pollTimeoutMs: 60,
        pollIntervalMs: 10,
        sleepFn: async () => {},
        getSessionUuidFn: () => "", // simulate app-ctl couldn't read uuid, server determined mismatch and cleared marker
        checkScreenLockedFn: () => false,
        fallbackSystemLockFn: async () => {
          fallbackCalls += 1;
          return { ok: true, method: "mock", screenLocked: true };
        },
        fetchFn: async (url) => {
          if (url.endsWith("/api/locked-use/relock")) {
            relockPosts += 1;
            fs.unlinkSync(env.markerPath); // server clears stale marker
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                relocked: false,
                differentSession: true,
                action: "cleared_different_session",
                markerCleared: true,
                markerSessionUuid: "sess-old-boot",
                currentSessionUuid: "sess-new-boot",
              }),
            };
          }
          pollAfterRelock += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              status: {
                lockedUseActive: false,
                screenLocked: false,
                state: "idle",
                persistedMarkerActive: true,
              },
            }),
          };
        },
      },
    );
    assert.equal(serverClearedDifferent.ok, true);
    assert.equal(serverClearedDifferent.action, "cleared_different_session");
    assert.equal(serverClearedDifferent.differentSession, true);
    assert.equal(serverClearedDifferent.fallbackUsed, false);
    assert.equal(serverClearedDifferent.relocked, false);
    assert.equal(serverClearedDifferent.markerCleared, true);
    assert.equal(pollAfterRelock, 1, "must NOT poll after server returns cleared_different_session");
    assert.equal(fallbackCalls, 2, "must NOT trigger fallback lock after server returns cleared_different_session");

    // 7. status.state === 'relocking' with screenLocked=true must NOT count as confirmed locked yet
    let statusSeq = 0;
    const waitPastRelocking = await ensureLockedUseRelockedBeforeStop(
      { dataDir: env.dataDir, port: 19999 },
      {
        platform: "darwin",
        logger: makeSilentLogger(),
        pollTimeoutMs: 200,
        pollIntervalMs: 10,
        sleepFn: async () => {},
        fetchFn: async (url) => {
          if (url.endsWith("/api/locked-use/relock")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                status: { lockedUseActive: false, screenLocked: true, state: "relocking" },
              }),
            };
          }
          statusSeq += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              status:
                statusSeq === 1
                  ? { lockedUseActive: true, screenLocked: false, state: "active" }
                  : statusSeq === 2
                    ? { lockedUseActive: false, screenLocked: true, state: "relocking" }
                    : { lockedUseActive: false, screenLocked: true, state: "locked" },
            }),
          };
        },
      },
    );
    assert.equal(waitPastRelocking.ok, true);
    assert.equal(waitPastRelocking.action, "relocked_via_server");
    assert.equal(statusSeq, 3);
  } finally {
    env.cleanup();
  }
});
