import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  DEFAULT_LOCKED_USE_CONFIG,
  LockedUseManager,
  defaultGetMacConsoleSessionInfo,
  fallbackLockWithVerification,
  isHumanTakeoverRelockReason,
  normalizeLockedUseConfig,
  validateLockedUseConfigPatch,
} from "../src/locked-use-manager.mjs";
import {
  NATIVE_BROWSER_STREAM_PATH,
  createBrowserStreamWsServer,
} from "../src/browser-stream-ws.mjs";
import { WS_OPCODES, encodeWsFrame } from "../src/ws-codec.mjs";
import { createAdminServer } from "../src/admin-server.mjs";
import { SESSION_COOKIE_NAME, hashPassword } from "../src/remote-auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function loadUmdModule(relPath, extraGlobals = {}) {
  const code = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
  const mod = { exports: {} };
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    window: undefined,
    self: undefined,
    document: undefined,
    console,
    setTimeout,
    clearTimeout,
    URL,
    ...extraGlobals,
  });
  ctx.globalThis = ctx;
  vm.runInContext(code, ctx, { filename: relPath });
  return mod.exports;
}

function waitForCondition(predicate, { timeoutMs = 5000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const res = predicate();
        if (res) {
          resolve(res);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for condition (${timeoutMs}ms)`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function connectRawWs({ port, path: reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const key = headers["Sec-WebSocket-Key"] ?? crypto.randomBytes(16).toString("base64");
    const socket = net.connect({ host: "127.0.0.1", port });
    const receivedMessages = [];
    let rawHeaderBuf = Buffer.alloc(0);
    let handshakeDone = false;
    let rxChunks = [];
    let rxTotalBytes = 0;

    const parseServerFrames = (chunk) => {
      rxChunks.push(chunk);
      rxTotalBytes += chunk.length;
      const rxBuf = rxChunks.length === 1 ? rxChunks[0] : Buffer.concat(rxChunks, rxTotalBytes);
      rxChunks = [];
      rxTotalBytes = 0;

      let offset = 0;
      while (rxBuf.length - offset >= 2) {
        const b0 = rxBuf[offset];
        const b1 = rxBuf[offset + 1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let cursor = offset + 2;
        if (len === 126) {
          if (rxBuf.length - cursor < 2) break;
          len = rxBuf.readUInt16BE(cursor);
          cursor += 2;
        } else if (len === 127) {
          if (rxBuf.length - cursor < 8) break;
          len = Number(rxBuf.readBigUInt64BE(cursor));
          cursor += 8;
        }
        const maskLen = masked ? 4 : 0;
        if (rxBuf.length < cursor + maskLen + len) break;
        const payload = Buffer.from(rxBuf.subarray(cursor + maskLen, cursor + maskLen + len));
        offset = cursor + maskLen + len;
        if (opcode === WS_OPCODES.TEXT) {
          try {
            receivedMessages.push(JSON.parse(payload.toString("utf8")));
          } catch {
            receivedMessages.push({ _raw: payload.toString("utf8") });
          }
        }
      }
      if (offset < rxBuf.length) {
        rxChunks = [Buffer.from(rxBuf.subarray(offset))];
        rxTotalBytes = rxChunks[0].length;
      }
    };

    const client = {
      socket,
      receivedMessages,
      statusCode: 0,
      sendJson(obj) {
        const payload = Buffer.from(JSON.stringify(obj), "utf8");
        const mask = crypto.randomBytes(4);
        const masked = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i += 1) {
          masked[i] = payload[i] ^ mask[i & 3];
        }
        const lenHeader =
          payload.length < 126
            ? Buffer.from([0x80 | WS_OPCODES.TEXT, 0x80 | payload.length])
            : (() => {
                const h = Buffer.allocUnsafe(4);
                h[0] = 0x80 | WS_OPCODES.TEXT;
                h[1] = 0x80 | 126;
                h.writeUInt16BE(payload.length, 2);
                return h;
              })();
        socket.write(Buffer.concat([lenHeader, mask, masked]));
      },
      close() {
        try {
          socket.write(encodeWsFrame(WS_OPCODES.CLOSE, Buffer.alloc(0)));
        } catch {}
        socket.destroy();
      },
    };

    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
    });

    socket.on("data", (chunk) => {
      if (!handshakeDone) {
        rawHeaderBuf = Buffer.concat([rawHeaderBuf, chunk]);
        const endIdx = rawHeaderBuf.indexOf("\r\n\r\n");
        if (endIdx === -1) return;
        const headerText = rawHeaderBuf.subarray(0, endIdx).toString("latin1");
        const remainder = rawHeaderBuf.subarray(endIdx + 4);
        const statusLine = headerText.split("\r\n")[0] || "";
        const m = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})/);
        client.statusCode = m ? Number(m[1]) : 0;
        handshakeDone = true;
        if (remainder.length > 0) parseServerFrames(remainder);
        resolve(client);
      } else {
        parseServerFrames(chunk);
      }
    });

    socket.on("connect", () => {
      const reqHeaders = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ].join("\r\n");
      socket.write(reqHeaders);
    });
  });
}

function makeTempAdminEnv(extraConfig = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-locked-use-test-"));
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const configPath = path.join(tmpDir, "config.json");
  const cfg = {
    allowedSessions: [],
    allowAllSessions: false,
    dryRun: true,
    startPaused: true,
    stateFile: "state/sessions.json",
    agent: {
      provider: "agy",
      agyBin: "agy",
      cwd: tmpDir,
      useWarmPool: false,
      enableStandby: false,
    },
    remoteAccess: {
      enabled: false,
      host: "127.0.0.1",
      tunnelPort: 0,
      allowLoopbackBypass: true,
      passwordHash: "",
      sessionTtlDays: 7,
      tls: { enabled: false, port: 0, certPath: "", keyPath: "" },
    },
    ...extraConfig,
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");
  return {
    tmpDir,
    configPath,
    cleanup() {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function httpJson({ port, method = "GET", reqPath, body = undefined, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: {
          "X-Requested-With": "fetch",
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": payload.length,
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createFakeWsServer({ connected = true, screenLocked = true, onCommand = null } = {}) {
  const sent = [];
  let isConn = connected;
  let displayState = connected
    ? {
        screenLocked,
        displayAsleep: false,
        softLockActive: false,
        softLockStyle: "black",
        accessibilityGranted: false,
        windowMinimized: false,
        lockedUseActive: false,
        keychainLocked: true,
        updatedAt: Date.now(),
      }
    : null;
  let lockedUseState = connected
    ? {
        active: false,
        lockedUseActive: false,
        state: "idle",
        keychainLocked: true,
        curtainActive: false,
        curtainStyle: "black",
        pluginInstalled: true,
        lastError: "",
        updatedAt: Date.now(),
      }
    : null;

  return {
    sent,
    setConnected(val) {
      isConn = val;
    },
    setScreenLocked(val) {
      if (displayState) displayState.screenLocked = val;
    },
    isNativeConnected: () => isConn,
    getNativeDisplayState: () => (isConn && displayState ? { ...displayState } : null),
    getLockedUseState: () => (isConn && lockedUseState ? { ...lockedUseState } : null),
    pushLockedUseConfig: (cfg) => {
      sent.push({ type: "locked_use_config", ...cfg });
      return isConn;
    },
    sendLockedUseCommand: async (payload) => {
      sent.push(payload);
      if (!isConn) {
        return { ok: false, statusCode: 503, code: "NATIVE_STREAM_OFFLINE", error: "offline" };
      }
      if (onCommand) return onCommand(payload);
      if (payload.type === "locked_use_unlock") {
        lockedUseState = { ...lockedUseState, active: true, lockedUseActive: true, state: "active" };
        displayState = { ...displayState, screenLocked: false, lockedUseActive: true };
        return { ok: true, lockedUseActive: true, keychainLocked: true };
      }
      if (payload.type === "locked_use_release" && payload.relockNow) {
        lockedUseState = { ...lockedUseState, active: false, lockedUseActive: false, state: "idle" };
        displayState = { ...displayState, screenLocked: true, lockedUseActive: false };
        return { ok: true, lockedUseActive: false, screenLocked: true };
      }
      if (payload.type === "locked_use_relock") {
        lockedUseState = { ...lockedUseState, active: false, lockedUseActive: false, state: "idle" };
        displayState = { ...displayState, screenLocked: true, lockedUseActive: false };
        return { ok: true, lockedUseActive: false, screenLocked: true };
      }
      return { ok: true };
    },
  };
}

test("config.example.json and normalizeLockedUseConfig default to strict opt-in (enabled: false)", () => {
  const exampleCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config.example.json"), "utf8"));
  assert.deepEqual(exampleCfg.lockedUse, {
    enabled: false,
    autoUnlockForAutomations: true,
    autoUnlockForRemoteBrowser: true,
    autoUnlockForRemoteChat: false,
    autoUnlockForAgentGui: true,
    curtainStyle: "black",
    maxSessionMinutes: 30,
    idleRelockMinutes: 5,
    ticketTtlSeconds: 10,
    relockOnTaskFinish: true,
    virtualDisplayFallback: false,
  });

  assert.deepEqual(normalizeLockedUseConfig(undefined), DEFAULT_LOCKED_USE_CONFIG);
  assert.equal(normalizeLockedUseConfig({ curtainStyle: "invalid", maxSessionMinutes: 9999 }).curtainStyle, "black");
  assert.equal(normalizeLockedUseConfig({ maxSessionMinutes: 9999 }).maxSessionMinutes, 240);
  assert.equal(normalizeLockedUseConfig({ ticketTtlSeconds: 1 }).ticketTtlSeconds, 3);
  assert.equal(normalizeLockedUseConfig({ ticketTtlSeconds: 60 }).ticketTtlSeconds, 15);
  assert.equal(normalizeLockedUseConfig({ ticketTtlSeconds: 15 }).ticketTtlSeconds, 15);

  assert.equal(validateLockedUseConfigPatch("nope").ok, false);
  assert.equal(validateLockedUseConfigPatch({ enabled: "yes" }).ok, false);
  assert.equal(validateLockedUseConfigPatch({ curtainStyle: "neon" }).ok, false);
  assert.equal(validateLockedUseConfigPatch({ idleRelockMinutes: 0 }).ok, false);
  assert.equal(validateLockedUseConfigPatch({ ticketTtlSeconds: 2 }).ok, false);
  assert.equal(validateLockedUseConfigPatch({ ticketTtlSeconds: 16 }).ok, false);
  assert.equal(validateLockedUseConfigPatch({ ticketTtlSeconds: 15 }).ok, true);
  const patched = validateLockedUseConfigPatch(
    { enabled: true, curtainStyle: "wallpaper", maxSessionMinutes: 45 },
    DEFAULT_LOCKED_USE_CONFIG,
  );
  assert.equal(patched.ok, true);
  assert.equal(patched.config.enabled, true);
  assert.equal(patched.config.curtainStyle, "wallpaper");
  assert.equal(patched.config.maxSessionMinutes, 45);
  assert.equal(patched.config.autoUnlockForRemoteChat, false);
});

test("LockedUseManager enforces opt-in, multi-lease refcounting, relockOnTaskFinish, expiry, and forceRelock", async () => {
  const fakeWs = createFakeWsServer({ connected: true, screenLocked: true });
  const events = [];
  const manager = new LockedUseManager({
    config: { enabled: false },
    wsServer: fakeWs,
  });
  manager.on("locked_use_updated", (st) => events.push(st));

  try {
    // 1. Disabled by default -> reject unlock
    const denied = await manager.acquireLease({ source: "manual" });
    assert.equal(denied.ok, false);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.code, "LOCKED_USE_DISABLED");

    // 2. Enable and acquire two concurrent leases
    manager.applyConfig({ enabled: true, relockOnTaskFinish: true });
    const [acqA, acqB] = await Promise.all([
      manager.acquireLease({ leaseId: "lease_a", source: "automation", reason: "task A" }),
      manager.acquireLease({ leaseId: "lease_b", source: "remote_browser", reason: "browser B" }),
    ]);
    assert.equal(acqA.ok, true);
    assert.equal(acqB.ok, true);
    assert.equal(acqA.reused, false);
    assert.equal(acqB.reused, true);
    assert.equal(manager.getStatus().activeLeaseCount, 2);

    const acquireMsgs = fakeWs.sent.filter((m) => m.type === "locked_use_unlock");
    assert.equal(acquireMsgs.length, 1, "concurrent leases must not double-issue unlock tickets");

    // 3. Releasing first lease must NOT relock
    const relA = await manager.releaseLease("lease_a", { relockNow: true });
    assert.equal(relA.released, true);
    assert.equal(relA.relocked, false);
    assert.equal(relA.activeLeaseCount, 1);
    assert.equal(fakeWs.sent.filter((m) => m.type === "locked_use_release").length, 0);

    // 4. Releasing last lease triggers locked_use_release(..., relockNow: true)
    const relB = await manager.releaseLease("lease_b");
    assert.equal(relB.released, true);
    assert.equal(relB.relocked, true);
    assert.equal(relB.activeLeaseCount, 0);
    const lastRelease = fakeWs.sent.filter((m) => m.type === "locked_use_release").at(-1);
    assert.equal(lastRelease.relockNow, true);

    // 5. relockOnTaskFinish = false sends relockNow: false on normal release
    manager.applyConfig({ enabled: true, relockOnTaskFinish: false });
    await manager.acquireLease({ leaseId: "lease_c", source: "automation" });
    const relC = await manager.releaseLease("lease_c", { relockNow: false });
    assert.equal(relC.relocked, false);
    assert.equal(fakeWs.sent.filter((m) => m.type === "locked_use_release").at(-1).relockNow, false);

    // 6. Expiry cleans up orphan lease and forces relockNow: true
    await manager.acquireLease({ leaseId: "lease_exp", source: "automation", ttlMinutes: 0.001 });
    await waitForCondition(() => manager.getStatus().activeLeaseCount === 0, { timeoutMs: 2000 });
    assert.equal(fakeWs.sent.filter((m) => m.type === "locked_use_release").at(-1).relockNow, true);

    // 7. forceRelock clears all leases and emits locked_use_relock
    await manager.acquireLease({ leaseId: "lease_f1", source: "manual" });
    await manager.acquireLease({ leaseId: "lease_f2", source: "automation" });
    const forced = await manager.forceRelock("emergency");
    assert.equal(forced.ok, true);
    assert.equal(forced.clearedLeases, 2);
    assert.equal(manager.getStatus().activeLeaseCount, 0);
    assert.equal(fakeWs.sent.filter((m) => m.type === "locked_use_relock").length, 1);
    assert.ok(events.length >= 5);
  } finally {
    manager.dispose();
  }
});

test("LockedUseManager clears stale leases after external native relock (and keeps them while unlocking)", async () => {
  let screenLocked = true;
  let lockedUseActive = false;
  let phase = "idle";
  let unlockCount = 0;

  const mockWs = {
    isNativeConnected: () => true,
    getNativeDisplayState: () => ({ screenLocked, lockedUseActive, updatedAt: Date.now() }),
    getLockedUseState: () => ({ active: lockedUseActive, lockedUseActive, state: phase, updatedAt: Date.now() }),
    pushLockedUseConfig: () => true,
    sendLockedUseCommand: async (payload) => {
      if (payload.type === "locked_use_unlock") {
        unlockCount += 1;
        screenLocked = false;
        lockedUseActive = true;
        phase = "active";
        return { ok: true, lockedUseActive: true, screenLocked: false };
      }
      return { ok: true };
    },
  };

  const manager = new LockedUseManager({ config: { enabled: true }, wsServer: mockWs });
  try {
    // task_1 acquires unlock #1
    const r1 = await manager.acquireLease({ leaseId: "task_1", source: "automation" });
    assert.equal(r1.ok, true);
    assert.equal(r1.reused, false);
    assert.equal(unlockCount, 1);
    assert.equal(manager.getStatus().activeLeaseCount, 1);

    // Transient unlocking state must NOT clear active lease
    screenLocked = true;
    lockedUseActive = false;
    phase = "unlocking";
    manager.handleNativeStateUpdate();
    assert.equal(manager.getStatus().activeLeaseCount, 1);

    // External physical/idle/lock event relocks Mac -> clears task_1 lease
    phase = "idle";
    manager.handleNativeStateUpdate();
    assert.equal(manager.getStatus().activeLeaseCount, 0);
    assert.ok(manager.getStatus().lastRelockAt);

    // task_2 must issue a fresh locked_use_unlock (unlockCount -> 2)
    const r2 = await manager.acquireLease({ leaseId: "task_2", source: "automation" });
    assert.equal(r2.ok, true);
    assert.equal(r2.reused, false);
    assert.equal(unlockCount, 2);
    assert.equal(manager.getStatus().activeLeaseCount, 1);

    // Even if display_state relocks via handleNativeConnectionChange(), lease clears cleanly
    screenLocked = true;
    lockedUseActive = false;
    phase = "idle";
    manager.handleNativeConnectionChange();
    assert.equal(manager.getStatus().activeLeaseCount, 0);

    // Even if task_3 races before handleNativeStateUpdate(), acquireLease reconciles and unlocks (#3)
    const r3 = await manager.acquireLease({ leaseId: "task_3", source: "remote_browser" });
    assert.equal(r3.ok, true);
    assert.equal(unlockCount, 3);
    screenLocked = true;
    lockedUseActive = false;
    phase = "idle";
    const r4 = await manager.acquireLease({ leaseId: "task_3", source: "remote_browser" });
    assert.equal(r4.ok, true);
    assert.equal(r4.reused, false);
    assert.equal(unlockCount, 4);
  } finally {
    manager.dispose();
  }
});

test("LockedUseManager.runPreflight degrades safely on non-macOS, missing script, and injected errors", async () => {
  const nonMac = new LockedUseManager({ platform: "linux", repoRoot: "/nonexistent" });
  const r1 = await nonMac.runPreflight();
  assert.equal(r1.ok, false);
  assert.equal(r1.supported, false);
  assert.equal(r1.degraded, true);
  assert.ok(r1.checks.length >= 4);
  nonMac.dispose();

  const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-missing-"));
  const macMissing = new LockedUseManager({ platform: "darwin", repoRoot: missingDir });
  try {
    const r2 = await macMissing.runPreflight();
    assert.equal(r2.ok, false);
    assert.equal(r2.scriptMissing, true);
    assert.equal(r2.degraded, true);
  } finally {
    macMissing.dispose();
    fs.rmSync(missingDir, { recursive: true, force: true });
  }

  const throwing = new LockedUseManager({
    platform: "darwin",
    runPreflightFn: async () => {
      throw new Error("boom");
    },
  });
  const r3 = await throwing.runPreflight();
  assert.equal(r3.ok, false);
  assert.equal(r3.degraded, true);
  assert.match(r3.summary, /boom/);
  throwing.dispose();

  const realShapeMgr = new LockedUseManager({
    platform: "darwin",
    runPreflightFn: async () => ({
      ok: true,
      platform: "darwin",
      builtBundle: { exists: true, universal: true, archs: ["x86_64", "arm64"], codesignValid: true },
      installedBundle: { exists: false, ownerRoot: false, universal: false, codesignValid: false },
      authorizationDb: { screensaverHasCustomRight: false, screensaverHasNativeFallback: true },
      environment: { sipEnabled: true, screenLocked: true, keychainLocked: false, codesignIdentity: "Local" },
      installCommand: "sudo bash macos/locked-use-plugin/install.sh --confirm-system-install",
      rollbackCommand: "sudo bash macos/locked-use-plugin/uninstall.sh",
    }),
  });
  const r4 = await realShapeMgr.runPreflight();
  assert.equal(r4.ok, true);
  assert.equal(r4.pluginInstalled, false);
  assert.equal(r4.checks.find((c) => c.id === "universal_arch").ok, true);
  assert.equal(r4.checks.find((c) => c.id === "code_signature").ok, true);
  assert.equal(r4.checks.find((c) => c.id === "authorization_db").ok, true);
  assert.match(r4.summary, /尚未安装/);
  realShapeMgr.dispose();
});

test("browser-stream-ws supports locked_use_config auto-push, state parsing, requestId correlation, timeout, and offline fallback", async () => {
  const stateEvents = [];
  const wsServer = createBrowserStreamWsServer({
    onLockedUseStateChange: (st) => stateEvents.push(st),
  });
  const httpServer = http.createServer();
  wsServer.attachServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();

  try {
    // Offline fast fail
    const offlineRes = await wsServer.sendLockedUseCommand({ type: "locked_use_unlock" });
    assert.equal(offlineRes.ok, false);
    assert.equal(offlineRes.statusCode, 503);
    assert.equal(offlineRes.code, "NATIVE_STREAM_OFFLINE");

    // Pre-cache config before native connects
    assert.equal(wsServer.pushLockedUseConfig({ enabled: true, curtainStyle: "wallpaper" }), false);

    const native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    assert.equal(native.statusCode, 101);

    // hello pushes cached locked_use_config and records lockedUseActive / keychainLocked
    native.sendJson({
      type: "hello",
      screenLocked: true,
      lockedUseActive: false,
      keychainLocked: true,
    });
    await waitForCondition(() => native.receivedMessages.some((m) => m.type === "locked_use_config"));
    const pushedCfg = native.receivedMessages.find((m) => m.type === "locked_use_config");
    assert.equal(pushedCfg.enabled, true);
    assert.equal(pushedCfg.curtainStyle, "wallpaper");
    assert.equal(wsServer.getNativeDisplayState().keychainLocked, true);
    assert.equal(wsServer.getNativeDisplayState().lockedUseActive, false);

    // locked_use_state updates both getLockedUseState and getNativeDisplayState
    native.sendJson({
      type: "locked_use_state",
      active: true,
      state: "active",
      keychainLocked: true,
      pluginInstalled: true,
      curtainActive: true,
      brokerReady: true,
      lastError: null,
      unlockedAt: 1700000001000,
      expiresAt: 1700000060000,
    });
    await waitForCondition(() => wsServer.getLockedUseState()?.lockedUseActive === true);
    assert.equal(wsServer.getNativeDisplayState().lockedUseActive, true);
    assert.equal(wsServer.getLockedUseState().pluginInstalled, true);
    assert.equal(wsServer.getLockedUseState().helperReady, true);
    assert.equal(wsServer.getLockedUseState().lastError, "");
    assert.equal(wsServer.getLockedUseState().lastUnlockAt, 1700000001000);
    assert.equal(wsServer.getLockedUseState().sessionExpiresAt, 1700000060000);
    assert.ok(stateEvents.length >= 1);

    // Concurrent requestId correlation (out-of-order replies)
    const p1 = wsServer.sendLockedUseCommand({ type: "locked_use_status", requestId: "req_1" }, { timeoutMs: 2000 });
    const p2 = wsServer.sendLockedUseCommand({ type: "locked_use_status", requestId: "req_2" }, { timeoutMs: 2000 });
    await waitForCondition(
      () =>
        native.receivedMessages.some((m) => m.requestId === "req_1") &&
        native.receivedMessages.some((m) => m.requestId === "req_2"),
    );
    native.sendJson({ type: "locked_use_result", requestId: "req_2", ok: true, tag: "second" });
    native.sendJson({ type: "locked_use_result", requestId: "req_1", ok: true, tag: "first" });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.tag, "first");
    assert.equal(r2.tag, "second");

    // Timeout
    const timeoutRes = await wsServer.sendLockedUseCommand(
      { type: "locked_use_unlock", requestId: "req_slow" },
      { timeoutMs: 120 },
    );
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.statusCode, 504);
    assert.equal(timeoutRes.code, "LOCKED_USE_TIMEOUT");

    // Mid-flight disconnect settles pending request cleanly
    const pendingDrop = wsServer.sendLockedUseCommand(
      { type: "locked_use_relock", requestId: "req_drop" },
      { timeoutMs: 5000 },
    );
    await waitForCondition(() => native.receivedMessages.some((m) => m.requestId === "req_drop"));
    native.close();
    const dropRes = await pendingDrop;
    assert.equal(dropRes.ok, false);
    assert.equal(dropRes.statusCode, 503);
    assert.equal(dropRes.code, "NATIVE_STREAM_OFFLINE");
  } finally {
    wsServer.closeAll();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test("admin-server REST /api/locked-use/* routes, auth enforcement, config push, and automation/browser/remote-chat leases", async () => {
  const password = "test-password-123";
  const env = makeTempAdminEnv({
    remoteAccess: {
      enabled: true,
      host: "127.0.0.1",
      tunnelPort: 0,
      allowLoopbackBypass: false,
      passwordHash: hashPassword(password),
      sessionTtlDays: 7,
      tls: { enabled: false, port: 0, certPath: "", keyPath: "" },
    },
  });

  const timelineEvents = [];
  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    remoteBrowserLockedUseIdleMs: 120,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    runLockedUsePreflight: async () => ({
      ok: true,
      pluginInstalled: true,
      universal: true,
      signed: true,
      authorizationDbOk: true,
      summary: "所有预检通过",
    }),
    executeAutomationTask: async (task) => {
      timelineEvents.push({ step: "task_run", activeLeases: srv.lockedUseManager.getStatus().activeLeaseCount });
      if (task?.name === "fail_task") throw new Error("task failure");
      return { ok: true, summary: "done" };
    },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;

  try {
    // 1. Unauthenticated request blocked with 401
    const unauth = await httpJson({ port, reqPath: "/api/locked-use/status" });
    assert.equal(unauth.status, 401);

    // Login to get authenticated remote cookie
    const loginRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/auth/login",
      body: { password },
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = (loginRes.headers["set-cookie"] || [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    assert.ok(cookieHeader);
    const authHeaders = { Cookie: cookieHeader };

    // 2. Default status disabled + included in /api/status
    const stRes = await httpJson({ port, reqPath: "/api/locked-use/status", headers: authHeaders });
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.status.enabled, false);

    const combined = await httpJson({ port, reqPath: "/api/status", headers: authHeaders });
    assert.equal(combined.json.status.lockedUse.enabled, false);

    // 3. Unlock denied while disabled
    const unlockDisabled = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: {},
    });
    assert.equal(unlockDisabled.status, 403);
    assert.equal(unlockDisabled.json.code, "LOCKED_USE_DISABLED");

    // 4. Preflight works
    const pfRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/preflight",
      headers: authHeaders,
      body: {},
    });
    assert.equal(pfRes.status, 200);
    assert.equal(pfRes.json.preflight.ok, true);
    assert.equal(pfRes.json.status.pluginInstalled, true);

    // 5. Connect native client (loopback WS)
    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    assert.equal(native.statusCode, 101);
    const nativeCommands = [];
    const origOnData = native.socket.listeners("data").at(-1);
    void origOnData;

    native.sendJson({ type: "hello", screenLocked: true, lockedUseActive: false, keychainLocked: true });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);

    // Auto-respond to native locked_use commands
    const replyLoop = setInterval(() => {
      for (const msg of native.receivedMessages) {
        if (!msg.requestId || nativeCommands.includes(msg.requestId)) continue;
        nativeCommands.push(msg.requestId);
        if (msg.type === "locked_use_unlock") {
          timelineEvents.push({ step: "acquire", source: msg.source });
          native.sendJson({
            type: "locked_use_result",
            requestId: msg.requestId,
            ok: true,
            lockedUseActive: true,
            keychainLocked: true,
            screenLocked: false,
            state: "active",
          });
        } else if (msg.type === "locked_use_release") {
          timelineEvents.push({ step: "release", relockNow: msg.relockNow, reason: msg.reason });
          native.sendJson({
            type: "locked_use_result",
            requestId: msg.requestId,
            ok: true,
            lockedUseActive: false,
            keychainLocked: true,
            screenLocked: Boolean(msg.relockNow),
            state: "idle",
          });
        } else if (msg.type === "locked_use_relock") {
          timelineEvents.push({ step: "relock", reason: msg.reason });
          native.sendJson({
            type: "locked_use_result",
            requestId: msg.requestId,
            ok: true,
            lockedUseActive: false,
            screenLocked: true,
            state: "idle",
          });
        }
      }
    }, 10);

    try {
      // 6. PUT /api/locked-use/config persists & pushes locked_use_config
      const putRes = await httpJson({
        port,
        method: "PUT",
        reqPath: "/api/locked-use/config",
        headers: authHeaders,
        body: {
          enabled: true,
          autoUnlockForAutomations: true,
          autoUnlockForRemoteBrowser: true,
          autoUnlockForRemoteChat: true,
        },
      });
      assert.equal(putRes.status, 200);
      assert.equal(putRes.json.config.enabled, true);
      const savedDiskCfg = JSON.parse(fs.readFileSync(env.configPath, "utf8"));
      assert.equal(savedDiskCfg.lockedUse.enabled, true);
      await waitForCondition(() =>
        native.receivedMessages.some((m) => m.type === "locked_use_config" && m.enabled === true),
      );

      // 7. Manual unlock -> release -> relock REST flow
      const unlockRes = await httpJson({
        port,
        method: "POST",
        reqPath: "/api/locked-use/unlock",
        headers: authHeaders,
        body: { source: "manual", reason: "test unlock" },
      });
      assert.equal(unlockRes.status, 200);
      assert.ok(unlockRes.json.leaseId);
      assert.equal(unlockRes.json.activeLeaseCount, 1);

      const relRes = await httpJson({
        port,
        method: "POST",
        reqPath: "/api/locked-use/release",
        headers: authHeaders,
        body: { leaseId: unlockRes.json.leaseId },
      });
      assert.equal(relRes.status, 200);
      assert.equal(relRes.json.relocked, true);

      const relockRes = await httpJson({
        port,
        method: "POST",
        reqPath: "/api/locked-use/relock",
        headers: authHeaders,
        body: { reason: "manual_test" },
      });
      assert.equal(relockRes.status, 200);
      assert.equal(relockRes.json.relocked, true);

      // 8. Automation run auto-acquires before running and releases in finally
      timelineEvents.length = 0;
      native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
      await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);
      const createdAuto = await httpJson({
        port,
        method: "POST",
        reqPath: "/api/automations",
        headers: authHeaders,
        body: {
          name: "锁屏巡检测试",
          prompt: "hello",
          scheduleType: "interval",
          intervalMinutes: 60,
          enabled: false,
        },
      });
      assert.equal(createdAuto.status, 201);
      const taskId = createdAuto.json.task.id;
      const runRes = await httpJson({
        port,
        method: "POST",
        reqPath: `/api/automations/${encodeURIComponent(taskId)}/run`,
        headers: authHeaders,
        body: {},
      });
      assert.equal(runRes.status, 200);
      await waitForCondition(() => timelineEvents.some((e) => e.step === "release"));
      const steps = timelineEvents.map((e) => e.step);
      assert.ok(steps.indexOf("acquire") < steps.indexOf("task_run"));
      assert.ok(steps.indexOf("task_run") < steps.indexOf("release"));
      assert.equal(timelineEvents.find((e) => e.step === "acquire").source, "automation");
      assert.equal(srv.lockedUseManager.getStatus().activeLeaseCount, 0);

      // 9. Remote browser command acquires lease on locked screen and releases after idleMs
      timelineEvents.length = 0;
      native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
      await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);
      const chatCreated = srv.collabChats.createChat({ title: "浏览器联动测试", autoStart: false });
      srv.browserBridge.dispatchCommand = async () => ({ ok: true, url: "https://example.com" });
      const cmdRes = await httpJson({
        port,
        method: "POST",
        reqPath: `/api/chats/${encodeURIComponent(chatCreated.id)}/browser/command`,
        headers: authHeaders,
        body: { action: "state" },
      });
      assert.equal(cmdRes.status, 200);
      assert.equal(timelineEvents.some((e) => e.step === "acquire" && e.source === "remote_browser"), true);
      await waitForCondition(
        () => timelineEvents.some((e) => e.step === "release" && e.reason === "remote_browser_idle"),
        { timeoutMs: 2000 },
      );

      // 10. Remote authenticated chat message acquires & releases lease when autoUnlockForRemoteChat=true
      timelineEvents.length = 0;
      native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
      await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);
      const origSendOwner = srv.collabChats.sendOwnerMessage.bind(srv.collabChats);
      srv.collabChats.sendOwnerMessage = async () => {
        timelineEvents.push({ step: "chat_send", activeLeases: srv.lockedUseManager.getStatus().activeLeaseCount });
        return { ok: true, chat: srv.collabChats.getChat(chatCreated.id) };
      };
      try {
        const msgRes = await httpJson({
          port,
          method: "POST",
          reqPath: `/api/chats/${encodeURIComponent(chatCreated.id)}/messages`,
          headers: authHeaders,
          body: { text: "ping" },
        });
        assert.equal(msgRes.status, 200);
      } finally {
        srv.collabChats.sendOwnerMessage = origSendOwner;
      }
      assert.deepEqual(
        timelineEvents.map((e) => e.step),
        ["acquire", "chat_send", "release"],
      );
      assert.equal(timelineEvents[0].source, "remote_chat");
      assert.equal(timelineEvents[1].activeLeases, 1);

      // 11. index.html includes locked-use-panel assets with version fingerprinting
      const htmlRes = await httpJson({ port, reqPath: "/?unbundled=1", headers: authHeaders });
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.text, /locked-use-panel\.css\?v=/);
      assert.match(htmlRes.text, /locked-use-panel\.js\?v=/);
      assert.match(htmlRes.text, /id="lockedUseSettingsMount"/);
      assert.match(htmlRes.text, /id="lockedUseActiveBanner"/);
    } finally {
      clearInterval(replyLoop);
    }
  } finally {
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});

test("RemoteBrowserStage auto-unlocks on screen_locked when enabled & ready, and stays minimal when disabled", async () => {
  const lockedUsePanel = loadUmdModule("src/ui/locked-use-panel.js");
  assert.equal(lockedUsePanel.formatStatusLabel({ enabled: false }).text, "未启用");
  assert.equal(lockedUsePanel.formatStatusLabel({ enabled: true, lockedUseActive: true }).text, "受控解锁运行中");
  assert.equal(lockedUsePanel.formatStatusLabel({ enabled: true, nativeConnected: false }).text, "原生离线");
  assert.equal(lockedUsePanel.formatStatusLabel({ enabled: true, nativeConnected: true, ready: true }).text, "已就绪");

  const stageMod = loadUmdModule("src/ui/remote-browser-stage.js");
  const makeEl = (tag = "div") => {
    const attrs = new Map();
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      innerHTML: "",
      textContent: "",
      style: {},
      disabled: false,
      children: [],
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => {
          const next = force === undefined ? !classes.has(n) : Boolean(force);
          if (next) classes.add(n);
          else classes.delete(n);
          return next;
        },
        contains: (n) => classes.has(n),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      addEventListener(type, fn) {
        this._listeners = this._listeners || {};
        (this._listeners[type] = this._listeners[type] || []).push(fn);
      },
      removeEventListener() {},
      dispatchClick(action) {
        for (const fn of this._listeners?.click || []) {
          fn({
            target: {
              closest: (sel) =>
                sel === "[data-rbs-action]"
                  ? { getAttribute: (k) => (k === "data-rbs-action" ? action : null) }
                  : null,
            },
          });
        }
      },
      querySelector(sel) {
        this._map = this._map || new Map();
        if (!this._map.has(sel)) this._map.set(sel, makeEl());
        return this._map.get(sel);
      },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
      remove() {},
      appendChild(c) {
        this.children.push(c);
      },
    };
    return el;
  };

  let unlockCalls = 0;
  let wsConnects = 0;
  class FakeWs {
    constructor() {
      wsConnects += 1;
      this.readyState = 0;
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }
  FakeWs.CONNECTING = 0;
  FakeWs.OPEN = 1;

  const host = makeEl("div");
  const fakeWin = {
    location: { protocol: "http:", host: "127.0.0.1:18766" },
    WorkbenchLockedUse: {
      getStatus: () => ({ enabled: false, ready: false }),
      requestUnlock: async () => {
        unlockCalls += 1;
        return { ok: true, status: { enabled: true, ready: true, lockedUseActive: true } };
      },
      onStatusChange: () => () => {},
    },
  };

  const inst = stageMod.create(host, {
    chatId: "chat_1",
    tabId: "tab_1",
    WebSocket: FakeWs,
    window: fakeWin,
    document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, createElement: makeEl },
    autoConnect: false,
  });

  // Disabled -> minimal lock screen, no manual authorization button, no auto-unlock
  inst.setStatus("screen_locked");
  const titleEl = host.querySelector("[data-rbs-overlay-title]");
  const detailEl = host.querySelector("[data-rbs-overlay-detail]");
  const actionsEl = host.querySelector("[data-rbs-overlay-actions]");
  assert.equal(titleEl.textContent, "Mac 已锁屏");
  assert.ok(detailEl.classList.contains("hidden"));
  assert.doesNotMatch(actionsEl.innerHTML, /locked_use_unlock/);
  assert.match(actionsEl.innerHTML, /网页代理/);
  assert.equal(unlockCalls, 0);

  // Enabled & ready -> auto-unlocks immediately without requiring user click and reconnects WS
  inst.updateLockedUseStatus({ enabled: true, ready: true, nativeConnected: true });
  await waitForCondition(() => unlockCalls === 1 && wsConnects === 1, { timeoutMs: 2000 });
  inst.destroy();
});

test("locked-use-panel surfaces backend lastError in .lu-error-bar and bounds ticketTtlSeconds to 3..15", () => {
  const mountEl = { innerHTML: "" };
  const bannerEl = {
    innerHTML: "",
    classes: new Set(["hidden"]),
    classList: {
      toggle(cls, force) {
        const next = force === undefined ? !this.classes.has(cls) : Boolean(force);
        if (next) this.classes.add(cls);
        else this.classes.delete(cls);
      },
    },
  };
  bannerEl.classList.classes = bannerEl.classes;
  const fakeDoc = {
    readyState: "complete",
    getElementById: (id) =>
      id === "lockedUseSettingsMount" ? mountEl : id === "lockedUseActiveBanner" ? bannerEl : null,
    addEventListener() {},
    querySelector: () => null,
  };
  const panel = loadUmdModule("src/ui/locked-use-panel.js", { document: fakeDoc });

  panel.applyStatus({
    enabled: true,
    nativeConnected: true,
    lockedUseActive: false,
    lastError: "票据已过期，请重试",
    config: { enabled: true, ticketTtlSeconds: 60 },
  });
  assert.match(mountEl.innerHTML, /id="luTicketTtlSeconds"[^>]*min="3" max="15"/);
  assert.match(mountEl.innerHTML, /value="15"/);
  assert.match(mountEl.innerHTML, /class="lu-error-bar"[^>]*>票据已过期，请重试</);
  assert.doesNotMatch(mountEl.innerHTML, /class="lu-error-bar hidden"/);
  assert.doesNotMatch(mountEl.innerHTML, /lu-boundary-note/);
  assert.doesNotMatch(mountEl.innerHTML, /toggle-desc/);
  assert.doesNotMatch(mountEl.innerHTML, /login\.keychain-db 已锁定/);

  panel.applyStatus({
    enabled: true,
    nativeConnected: true,
    lockedUseActive: true,
    lastError: "",
    config: { enabled: true, ticketTtlSeconds: 10 },
  });
  assert.match(mountEl.innerHTML, /class="lu-error-bar hidden"/);
  assert.match(bannerEl.innerHTML, /Mac 已解锁/);
  assert.match(bannerEl.innerHTML, />回锁</);
  assert.doesNotMatch(bannerEl.innerHTML, /login\.keychain-db/);
  assert.doesNotMatch(bannerEl.innerHTML, /活跃租约/);
});

test("locked-use-panel clears stale state.error when lockedUseActive becomes true and forwards auto flag on requestUnlock", async () => {
  const mountEl = { innerHTML: "" };
  const bannerEl = {
    innerHTML: "",
    classes: new Set(["hidden"]),
    classList: {
      toggle(cls, force) {
        const next = force === undefined ? !this.classes.has(cls) : Boolean(force);
        if (next) this.classes.add(cls);
        else this.classes.delete(cls);
      },
    },
  };
  bannerEl.classList.classes = bannerEl.classes;
  const sentBodies = [];
  const fakeDoc = {
    readyState: "complete",
    getElementById: (id) =>
      id === "lockedUseSettingsMount" ? mountEl : id === "lockedUseActiveBanner" ? bannerEl : null,
    addEventListener() {},
    querySelector: () => null,
  };
  const panel = loadUmdModule("src/ui/locked-use-panel.js", {
    document: fakeDoc,
    fetch: async (url, init = {}) => {
      if (url === "/api/locked-use/relock") {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: "历史回锁失败" }) };
      }
      if (url === "/api/locked-use/unlock") {
        sentBodies.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true, status: { enabled: true, lockedUseActive: true, lastError: "" } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  // Trigger stale state.error via failed relock
  await panel.requestRelock("manual_test");
  assert.match(mountEl.innerHTML, /class="lu-error-bar"[^>]*>历史回锁失败</);

  // applyStatus with lockedUseActive=true and empty lastError clears stale state.error
  panel.applyStatus({ enabled: true, nativeConnected: true, lockedUseActive: true, lastError: "" });
  assert.match(mountEl.innerHTML, /class="lu-error-bar hidden"/);

  // Re-create stale error, then clear via applySummary
  await panel.requestRelock("manual_test");
  assert.match(mountEl.innerHTML, /class="lu-error-bar"[^>]*>历史回锁失败</);
  panel.applySummary({ lockedUseActive: true, lastError: "" });
  assert.match(mountEl.innerHTML, /class="lu-error-bar hidden"/);

  // requestUnlock forwards auto:true and auto:false verbatim
  await panel.requestUnlock({ source: "remote_browser", reason: "auto", auto: true });
  await panel.requestUnlock({ source: "remote_browser", reason: "manual", auto: false });
  assert.deepEqual(sentBodies, [
    { source: "remote_browser", reason: "auto", auto: true },
    { source: "remote_browser", reason: "manual", auto: false },
  ]);
});

test("LockedUseManager resolves preflight.sh across [dataDir, repoRoot] (deduped) and exposes native socketPath", async () => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-root-a-"));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-root-b-"));
  const writeStubPreflight = (baseDir, tag) => {
    const dir = path.join(baseDir, "macos", "locked-use-plugin");
    fs.mkdirSync(dir, { recursive: true });
    const script = path.join(dir, "preflight.sh");
    fs.writeFileSync(
      script,
      `#!/usr/bin/env bash\nprintf '{"ok":true,"platform":"darwin","summary":"from:${tag}","cwd":"%s"}\\n' "$PWD"\n`,
      "utf8",
    );
    fs.chmodSync(script, 0o755);
  };

  try {
    // 1. Prefers dataDir over repoRoot when both exist (and runs with cwd=dataDir)
    writeStubPreflight(rootA, "dataDir");
    writeStubPreflight(rootB, "repoRoot");
    const preferData = new LockedUseManager({ platform: "darwin", dataDir: rootA, repoRoot: rootB });
    const rPrefer = await preferData.runPreflight();
    assert.equal(rPrefer.ok, true);
    assert.equal(rPrefer.summary, "from:dataDir");
    assert.equal(fs.realpathSync(rPrefer.cwd), fs.realpathSync(rootA));
    preferData.dispose();

    // 2. Falls back to repoRoot when dataDir lacks preflight.sh
    const emptyData = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-empty-"));
    try {
      const fallback = new LockedUseManager({ platform: "darwin", dataDir: emptyData, repoRoot: rootB });
      const rFallback = await fallback.runPreflight();
      assert.equal(rFallback.ok, true);
      assert.equal(rFallback.summary, "from:repoRoot");
      assert.equal(fs.realpathSync(rFallback.cwd), fs.realpathSync(rootB));
      fallback.dispose();

      // 3. Deduplicates identical dataDir/repoRoot cleanly
      const sameDir = new LockedUseManager({ platform: "darwin", dataDir: emptyData, repoRoot: emptyData });
      const rMissing = await sameDir.runPreflight();
      assert.equal(rMissing.ok, false);
      assert.equal(rMissing.scriptMissing, true);
      sameDir.dispose();
    } finally {
      fs.rmSync(emptyData, { recursive: true, force: true });
    }

    // 4. getStatus() exposes native-reported socketPath (and clears it when disconnected)
    let connected = true;
    const expectedSocket = "/Library/Application Support/AgentWorkbench/locked-use/run/broker.sock";
    const statusMgr = new LockedUseManager({
      config: { enabled: true },
      wsServer: {
        isNativeConnected: () => connected,
        getNativeDisplayState: () => (connected ? { screenLocked: true } : null),
        getLockedUseState: () =>
          connected ? { active: false, helperReady: true, socketPath: expectedSocket } : null,
        pushLockedUseConfig: () => connected,
      },
    });
    assert.equal(statusMgr.getStatus().socketPath, expectedSocket);
    connected = false;
    assert.equal(statusMgr.getStatus().socketPath, "");
    statusMgr.dispose();
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  }
});

test("locked-use-panel syncs root banner classes and measured CSS height variables across single, stacked, resize, and idle states", () => {
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      contains: (cls) => set.has(cls),
      add: (...names) => names.forEach((n) => set.add(n)),
      remove: (...names) => names.forEach((n) => set.delete(n)),
      toggle: (cls, force) => {
        const next = force === undefined ? !set.has(cls) : Boolean(force);
        if (next) set.add(cls);
        else set.delete(cls);
        return next;
      },
    };
  };

  const cssVars = new Map();
  const rootEl = {
    classList: makeClassList(),
    style: {
      setProperty: (k, v) => cssVars.set(k, String(v)),
      getPropertyValue: (k) => cssVars.get(k) || "",
      removeProperty: (k) => cssVars.delete(k),
    },
  };

  let sseMeasured = 35;
  let luMeasured = 31.4;
  let luHeightSawHasSse = null;

  const sseEl = {
    classList: makeClassList(["hidden"]),
    getBoundingClientRect: () => ({ height: sseEl.classList.contains("hidden") ? 0 : sseMeasured }),
  };
  const luEl = {
    innerHTML: "",
    classList: makeClassList(["hidden"]),
    getBoundingClientRect: () => {
      if (luEl.classList.contains("hidden")) return { height: 0 };
      luHeightSawHasSse = rootEl.classList.contains("has-sse-banner");
      return { height: luHeightSawHasSse ? 31.2 : luMeasured };
    },
  };
  const mountEl = { innerHTML: "" };

  const observed = [];
  let roCallback = null;
  class FakeResizeObserver {
    constructor(cb) {
      roCallback = cb;
    }
    observe(el) {
      observed.push(el);
    }
  }

  const winListeners = new Map();
  const rafQueue = [];
  let boundsSyncCalls = 0;
  const fakeWin = {
    addEventListener: (type, fn) => {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    visualViewport: {
      addEventListener: (type, fn) => {
        const key = `vv:${type}`;
        const list = winListeners.get(key) || [];
        list.push(fn);
        winListeners.set(key, list);
      },
    },
    AgentWorkbench: {
      syncNativeBrowserBounds: () => {
        boundsSyncCalls += 1;
      },
    },
  };
  const fakeDoc = {
    readyState: "complete",
    documentElement: rootEl,
    getElementById: (id) =>
      id === "lockedUseSettingsMount"
        ? mountEl
        : id === "lockedUseActiveBanner"
          ? luEl
          : id === "sseReconnectBanner"
            ? sseEl
            : null,
    addEventListener() {},
    querySelector: () => null,
  };

  const panel = loadUmdModule("src/ui/locked-use-panel.js", {
    document: fakeDoc,
    window: fakeWin,
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame: (fn) => rafQueue.push(fn),
  });
  const flushRaf = () => {
    while (rafQueue.length > 0) rafQueue.shift()();
  };

  // 1. Initial idle state: zero height variables & no banner classes
  assert.equal(rootEl.classList.contains("has-top-banner"), false);
  assert.equal(rootEl.classList.contains("has-sse-banner"), false);
  assert.equal(rootEl.classList.contains("has-lu-banner"), false);
  assert.equal(cssVars.get("--sse-banner-height"), "0px");
  assert.equal(cssVars.get("--lu-banner-height"), "0px");
  assert.equal(cssVars.get("--top-banner-height"), "0px");
  assert.ok(observed.includes(sseEl) && observed.includes(luEl), "both banners must be observed via ResizeObserver");

  // 2. Locked Use only (with safe-area simulated at 91.4px -> ceil to 92px)
  luMeasured = 91.4;
  panel.applyStatus({ enabled: true, lockedUseActive: true, activeLeaseCount: 1, keychainLocked: true });
  flushRaf();
  assert.equal(rootEl.classList.contains("has-top-banner"), true);
  assert.equal(rootEl.classList.contains("has-lu-banner"), true);
  assert.equal(rootEl.classList.contains("has-sse-banner"), false);
  assert.equal(luHeightSawHasSse, false);
  assert.equal(cssVars.get("--sse-banner-height"), "0px");
  assert.equal(cssVars.get("--lu-banner-height"), "92px");
  assert.equal(cssVars.get("--top-banner-height"), "92px");
  assert.equal(boundsSyncCalls, 1);

  // 3. Stacked SSE + Locked Use: has-sse-banner must toggle BEFORE measuring LU banner
  sseEl.classList.remove("hidden");
  sseMeasured = 93;
  const stacked = panel.syncTopBannerOffsets();
  flushRaf();
  assert.equal(stacked.sseVisible, true);
  assert.equal(stacked.luVisible, true);
  assert.equal(luHeightSawHasSse, true, "has-sse-banner must be set before reading Locked Use banner height");
  assert.equal(rootEl.classList.contains("has-top-banner"), true);
  assert.equal(rootEl.classList.contains("has-sse-banner"), true);
  assert.equal(rootEl.classList.contains("has-lu-banner"), true);
  assert.equal(cssVars.get("--sse-banner-height"), "93px");
  assert.equal(cssVars.get("--lu-banner-height"), "32px");
  assert.equal(cssVars.get("--top-banner-height"), "125px");
  assert.equal(boundsSyncCalls, 2);

  // 4. ResizeObserver update (e.g. narrow wrap expands SSE banner)
  sseMeasured = 114;
  roCallback();
  flushRaf();
  assert.equal(cssVars.get("--sse-banner-height"), "114px");
  assert.equal(cssVars.get("--top-banner-height"), "146px");

  // 5. Window resize + visualViewport resize + native fullscreen events re-measure
  sseEl.classList.add("hidden");
  luMeasured = 48;
  for (const fn of winListeners.get("workbench-native-fullscreen") || []) fn();
  flushRaf();
  assert.equal(rootEl.classList.contains("has-sse-banner"), false);
  assert.equal(rootEl.classList.contains("has-lu-banner"), true);
  assert.equal(rootEl.classList.contains("has-top-banner"), true);
  assert.equal(cssVars.get("--sse-banner-height"), "0px");
  assert.equal(cssVars.get("--lu-banner-height"), "48px");
  assert.equal(cssVars.get("--top-banner-height"), "48px");

  luMeasured = 54;
  for (const fn of winListeners.get("vv:resize") || []) fn();
  flushRaf();
  assert.equal(cssVars.get("--lu-banner-height"), "54px");
  assert.equal(cssVars.get("--top-banner-height"), "54px");

  // 6. Deactivate Locked Use -> full reset to 0px and idle classes
  panel.applyStatus({ enabled: true, lockedUseActive: false, activeLeaseCount: 0 });
  flushRaf();
  assert.equal(rootEl.classList.contains("has-top-banner"), false);
  assert.equal(rootEl.classList.contains("has-lu-banner"), false);
  assert.equal(rootEl.classList.contains("has-sse-banner"), false);
  assert.equal(cssVars.get("--sse-banner-height"), "0px");
  assert.equal(cssVars.get("--lu-banner-height"), "0px");
  assert.equal(cssVars.get("--top-banner-height"), "0px");

  // 7. CSS display:none (e.g. mobile full-screen workbench open) zeroes --lu-banner-height even without .hidden
  fakeWin.getComputedStyle = (el) => ({ display: el === luEl ? "none" : "flex" });
  panel.applyStatus({ enabled: true, lockedUseActive: true, activeLeaseCount: 1 });
  flushRaf();
  assert.equal(rootEl.classList.contains("has-lu-banner"), false);
  assert.equal(rootEl.classList.contains("has-top-banner"), false);
  assert.equal(cssVars.get("--lu-banner-height"), "0px");
  assert.equal(cssVars.get("--top-banner-height"), "0px");
});

test("CSS and app.js top-banner offset contracts avoid overlap, double safe-area, and macOS traffic-light collision", () => {
  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, "src/ui/styles.css"), "utf8");
  const luCss = fs.readFileSync(path.join(REPO_ROOT, "src/ui/locked-use-panel.css"), "utf8");
  const mobileCss = fs.readFileSync(path.join(REPO_ROOT, "src/ui/mobile.css"), "utf8");
  const appJs = fs.readFileSync(path.join(REPO_ROOT, "src/ui/app.js"), "utf8");

  // Root defaults and top-safe-area suppression when any banner is visible
  assert.match(stylesCss, /--sse-banner-height:\s*0px;/);
  assert.match(stylesCss, /--lu-banner-height:\s*0px;/);
  assert.match(stylesCss, /--top-banner-height:\s*0px;/);
  assert.match(stylesCss, /--top-safe-area:\s*env\(safe-area-inset-top,\s*0px\);/);
  assert.match(stylesCss, /html\.has-top-banner\s*\{[^}]*--top-safe-area:\s*0px;/s);
  assert.match(stylesCss, /html\.has-top-banner\s+\.app-shell\s*\{[^}]*top:\s*var\(--top-banner-height,\s*0px\);[^}]*height:\s*calc\(100vh\s*-\s*var\(--top-banner-height,\s*0px\)\);/s);
  assert.match(stylesCss, /html\.has-top-banner\s+\.modal-backdrop[\s\S]*?height:\s*calc\(var\(--app-height,\s*100%\)\s*-\s*var\(--top-banner-height,\s*0px\)\);/);
  assert.match(stylesCss, /html\.has-top-banner\.native-mac-titlebar:not\(\.native-mac-fullscreen\)\s+\.sidebar-head\s*\{[^}]*padding-left:\s*10px;/s);
  assert.match(stylesCss, /html\.has-top-banner\.sidebar-collapsed\.native-mac-titlebar:not\(\.native-mac-fullscreen\)\s+#primaryPane\s+\.chat-topbar\s*\{[^}]*padding-left:\s*16px;/s);

  // Locked Use banner stacks under SSE banner, drops duplicate safe-area when stacked, clears macOS traffic lights, shifts <=960px wb-shell
  assert.match(luCss, /\.lu-active-banner\s*\{[^}]*top:\s*calc\(var\(--app-offset-top,\s*0px\)\s*\+\s*var\(--sse-banner-height,\s*0px\)\);/s);
  assert.match(luCss, /html\.has-sse-banner\s+\.lu-active-banner\s*\{[^}]*padding-top:\s*6px;/s);
  assert.match(luCss, /html\.native-mac-titlebar:not\(\.native-mac-fullscreen\):not\(\.has-sse-banner\)\s+\.lu-active-banner\s*\{[^}]*min-height:\s*var\(--topbar-height,\s*48px\);/s);
  assert.match(luCss, /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*?html\.has-top-banner\s+\.wb-shell\s*\{[^}]*top:\s*calc\(var\(--app-offset-top,\s*0px\)\s*\+\s*var\(--top-banner-height,\s*0px\)\);/s);
  assert.match(luCss, /@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?html:has\(#workbenchPane:not\(\.hidden\)\)\s+\.lu-active-banner\s*\{[^}]*display:\s*none\s*!important;/s);

  // Calm Monochrome redlines for locked-use-panel.css
  assert.ok(!/border-left\s*:\s*[2-9]px\s+solid/i.test(luCss));
  assert.ok(!/border(?:-[a-z]+)?\s*:[^;]*dashed/i.test(luCss));
  assert.ok(!/@keyframes\s+[a-z0-9_-]*(spin|pulse|glow)/i.test(luCss));
  assert.ok(!/animation\s*:[^;]*(spin|pulse|glow)/i.test(luCss));
  assert.match(luCss, /html\.dark\s+\.lu-active-banner/);
  assert.doesNotMatch(luCss, /\.lu-boundary-note\b/, "dead .lu-boundary-note CSS must be removed");

  // mobile.css: ONLY .sse-reconnect-banner keeps direct env(safe-area-inset-top, 0px); all pushed chrome uses var(--top-safe-area, 0px)
  const directSafeTopMatches = mobileCss.match(/env\(safe-area-inset-top,\s*0px\)/g) || [];
  assert.equal(directSafeTopMatches.length, 1, "only .sse-reconnect-banner should directly consume env(safe-area-inset-top, 0px) in mobile.css");
  assert.match(mobileCss, /\.sse-reconnect-banner\s*\{[^}]*top:\s*var\(--app-offset-top,\s*0px\);/s);
  assert.match(mobileCss, /html\.has-lu-banner\s+\.sse-reconnect-banner\s*\{[^}]*border-bottom:\s*1px\s+solid\s+var\(--border\);/s);
  assert.match(mobileCss, /html\.native-mac-titlebar:not\(\.native-mac-fullscreen\)\s+\.sse-reconnect-banner\s*\{[^}]*min-height:\s*var\(--topbar-height,\s*48px\);/s);
  assert.match(mobileCss, /#workbenchPane\.wb-shell,[\s\S]*?top:\s*calc\(var\(--app-offset-top,\s*0px\)\s*\+\s*var\(--top-banner-height,\s*0px\)\);[\s\S]*?height:\s*calc\(var\(--app-height,\s*100%\)\s*-\s*var\(--top-banner-height,\s*0px\)\);/);
  assert.match(mobileCss, /\.gc-members-drawer\s*\{[^}]*top:\s*calc\(var\(--app-offset-top,\s*0px\)\s*\+\s*var\(--top-banner-height,\s*0px\)\);[^}]*height:\s*calc\(var\(--app-height,\s*100%\)\s*-\s*var\(--top-banner-height,\s*0px\)\);/s);
  assert.match(mobileCss, /\.sidebar-backdrop\s*\{[^}]*top:\s*calc\(var\(--app-offset-top,\s*0px\)\s*\+\s*var\(--top-banner-height,\s*0px\)\);[^}]*height:\s*calc\(var\(--app-height,\s*100%\)\s*-\s*var\(--top-banner-height,\s*0px\)\);/s);
  assert.match(mobileCss, /#globalSearchModal\.modal-backdrop,\s*\.cref-modal-backdrop\s*\{[^}]*top:\s*calc\(var\(--app-offset-top,\s*0px\)\s*\+\s*var\(--top-banner-height,\s*0px\)\);[^}]*height:\s*calc\(var\(--app-height,\s*100%\)\s*-\s*var\(--top-banner-height,\s*0px\)\);/s);
  assert.match(mobileCss, /\.settings-nav\s*\{[^}]*padding:\s*calc\(8px\s*\+\s*var\(--top-safe-area,\s*0px\)\)/s);
  assert.match(mobileCss, /\.modal-sheet\.modal-search,\s*\.cref-sheet\s*\{[^}]*padding-top:\s*var\(--top-safe-area,\s*0px\);/s);

  // app.js wires SSE banner toggle and native fullscreen transitions to shared syncTopBannerOffsets
  assert.match(appJs, /WINDOW_DRAG_REGION_SELECTOR[\s\S]*?\.lu-active-banner,\s*\.sse-reconnect-banner/);
  assert.match(appJs, /function setSseReconnectBanner\([\s\S]*?window\.WorkbenchLockedUse\?\.syncTopBannerOffsets\?\.\(\);/);
  assert.match(appJs, /const handleNativeFullscreenEvent\s*=\s*\(ev\)\s*=>\s*\{[\s\S]*?window\.WorkbenchLockedUse\?\.syncTopBannerOffsets\?\.\(\);/);
});

test("LockedUseManager persists active marker atomically, preserves native sessionUuid/ticketConsumed, and clears only on confirmed lock", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-marker-"));
  const markerPath = path.join(tmpDir, "state", "locked-use-active.json");
  let screenLocked = true;
  let lockedUseActive = false;
  let phase = "idle";

  const mockWs = {
    isNativeConnected: () => true,
    getNativeDisplayState: () => ({ screenLocked, lockedUseActive, stateReported: true, updatedAt: Date.now() }),
    getLockedUseState: () => ({
      active: lockedUseActive,
      lockedUseActive,
      state: phase,
      updatedAt: Date.now(),
    }),
    pushLockedUseConfig: () => true,
    sendLockedUseCommand: async (payload) => {
      if (payload.type === "locked_use_unlock") {
        // Simulate native writing its own marker with sessionUuid & ticketConsumed before ack returns
        fs.mkdirSync(path.dirname(markerPath), { recursive: true });
        fs.writeFileSync(
          markerPath,
          JSON.stringify({
            v: 1,
            active: true,
            source: "native",
            leaseId: payload.leaseId,
            reason: "native_unlock",
            sessionUuid: "sess-native-123",
            pid: 9999,
            ticketConsumed: true,
            unlockedAt: 1700000005555,
            updatedAt: 1700000005555,
          }),
          "utf8",
        );
        screenLocked = false;
        lockedUseActive = true;
        phase = "active";
        return { ok: true, lockedUseActive: true, screenLocked: false };
      }
      if (payload.type === "locked_use_relock") {
        // First simulate unconfirmed lock (screenLocked omitted) -> marker MUST stay
        return { ok: true, lockedUseActive: false };
      }
      return { ok: true };
    },
  };

  const mgr = new LockedUseManager({
    config: { enabled: true },
    dataDir: tmpDir,
    wsServer: mockWs,
    platform: "darwin",
    fallbackSystemLockFn: async () => ({ ok: true, method: "mock", screenLocked: true }),
    checkScreenLockedFn: () => screenLocked,
  });

  try {
    assert.equal(mgr.getMarkerPath(), markerPath);
    assert.equal(mgr.getStatus().persistedMarkerActive, false);

    const acq = await mgr.acquireLease({ leaseId: "lease_m1", source: "automation", reason: "server_merge_check" });
    assert.equal(acq.ok, true);
    assert.equal(mgr.getStatus().persistedMarkerActive, true);

    const markerAfterAcquire = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    assert.equal(markerAfterAcquire.v, 1);
    assert.equal(markerAfterAcquire.active, true);
    assert.equal(markerAfterAcquire.source, "server");
    assert.equal(markerAfterAcquire.leaseId, "lease_m1");
    assert.equal(markerAfterAcquire.reason, "server_merge_check");
    assert.equal(markerAfterAcquire.sessionUuid, "sess-native-123");
    assert.equal(markerAfterAcquire.ticketConsumed, true);
    assert.equal(markerAfterAcquire.unlockedAt, 1700000005555);
    assert.equal(typeof markerAfterAcquire.updatedAt, "number");
    assert.equal(fs.readdirSync(path.dirname(markerPath)).filter((f) => f.endsWith(".tmp")).length, 0);

    // Unconfirmed relock (screenLocked omitted) must NOT delete marker
    await mgr.forceRelock("unconfirmed_test");
    assert.equal(fs.existsSync(markerPath), true);
    assert.equal(mgr.getStatus().persistedMarkerActive, true);

    // Unlocking transient state with screenLocked=true must NOT delete marker
    screenLocked = true;
    lockedUseActive = false;
    phase = "unlocking";
    mgr.handleNativeStateUpdate();
    assert.equal(fs.existsSync(markerPath), true);

    // Confirmed locked (screenLocked=true && !lockedUseActive && state!=='unlocking') clears marker
    phase = "idle";
    mgr.handleNativeStateUpdate();
    assert.equal(fs.existsSync(markerPath), false);
    assert.equal(mgr.getStatus().persistedMarkerActive, false);
  } finally {
    mgr.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LockedUseManager triggers fallback lock on native WS disconnect and handles grace-window reconnect", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-disconnect-"));
  const markerPath = path.join(tmpDir, "state", "locked-use-active.json");
  let connected = true;
  let screenLocked = true;
  let lockedUseActive = false;
  let stateReported = true;
  let osScreenLocked = false;
  let fallbackCalls = 0;
  const relockReasons = [];

  const mockWs = {
    isNativeConnected: () => connected,
    getNativeDisplayState: () =>
      connected ? { screenLocked, lockedUseActive, stateReported, updatedAt: Date.now() } : null,
    getLockedUseState: () =>
      connected
        ? { active: lockedUseActive, lockedUseActive, state: lockedUseActive ? "active" : "idle", updatedAt: Date.now() }
        : null,
    pushLockedUseConfig: () => connected,
    sendLockedUseCommand: async (payload) => {
      if (payload.type === "locked_use_unlock") {
        screenLocked = false;
        lockedUseActive = true;
        osScreenLocked = false;
        return { ok: true, lockedUseActive: true, screenLocked: false };
      }
      if (payload.type === "locked_use_relock") {
        relockReasons.push(payload.reason);
        screenLocked = true;
        lockedUseActive = false;
        osScreenLocked = true;
        return { ok: true, lockedUseActive: false, screenLocked: true };
      }
      return { ok: true };
    },
  };

  const mgr = new LockedUseManager({
    config: { enabled: true },
    dataDir: tmpDir,
    wsServer: mockWs,
    platform: "darwin",
    nativeDisconnectRelockGraceMs: 80,
    checkScreenLockedFn: () => osScreenLocked,
    fallbackSystemLockFn: async () => {
      fallbackCalls += 1;
      osScreenLocked = true;
      return { ok: true, method: "mock", screenLocked: true };
    },
  });

  try {
    // Scenario 1: Disconnect without reconnect -> fallback fires after grace and clears marker
    await mgr.acquireLease({ leaseId: "l1", source: "automation" });
    assert.equal(fs.existsSync(markerPath), true);
    connected = false;
    mgr.handleNativeStateUpdate(); // mirrors browser-stream-ws firing notifyLockedUseStateChange before notifyStateChange
    mgr.handleNativeConnectionChange();
    await waitForCondition(() => fallbackCalls === 1, { timeoutMs: 2000 });
    assert.equal(fs.existsSync(markerPath), false);

    // Scenario 2: Reconnect within grace reporting screenLocked=true -> cancels fallback and clears marker
    connected = true;
    screenLocked = true;
    lockedUseActive = false;
    osScreenLocked = false;
    await mgr.acquireLease({ leaseId: "l2", source: "automation" });
    assert.equal(fs.existsSync(markerPath), true);
    connected = false;
    mgr.handleNativeConnectionChange();
    await new Promise((r) => setTimeout(r, 20));
    connected = true;
    stateReported = true;
    screenLocked = true;
    lockedUseActive = false;
    mgr.handleNativeConnectionChange();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fallbackCalls, 1, "reconnecting locked must cancel fallback lock");
    assert.equal(fs.existsSync(markerPath), false);

    // Scenario 3: Reconnect within grace reporting screenLocked=false -> cancels fallback and immediately forceRelocks
    screenLocked = true;
    lockedUseActive = false;
    osScreenLocked = false;
    await mgr.acquireLease({ leaseId: "l3", source: "automation" });
    connected = false;
    mgr.handleNativeConnectionChange();
    await new Promise((r) => setTimeout(r, 20));
    // Initial upgrade with stateReported=false must NOT cancel timer prematurely
    connected = true;
    stateReported = false;
    screenLocked = false;
    lockedUseActive = false;
    mgr.handleNativeConnectionChange();
    // Real hello arrives reporting unlocked
    stateReported = true;
    screenLocked = false;
    lockedUseActive = true;
    mgr.handleNativeStateUpdate();
    await waitForCondition(() => relockReasons.includes("native_reconnected_stale_marker"), { timeoutMs: 2000 });
    assert.equal(fallbackCalls, 1, "reconnecting unlocked should relock via native, not fallback");
    assert.equal(fs.existsSync(markerPath), false);
  } finally {
    mgr.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LockedUseManager keeps marker if fallback lock fails to confirm screenLocked", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-fb-fail-"));
  const markerPath = path.join(tmpDir, "state", "locked-use-active.json");
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify({ v: 1, active: true, source: "native", sessionUuid: "s1", ticketConsumed: true }), "utf8");
  let fallbackCalls = 0;

  const mgr = new LockedUseManager({
    config: { enabled: true },
    dataDir: tmpDir,
    platform: "darwin",
    checkScreenLockedFn: () => false,
    fallbackSystemLockFn: async () => {
      fallbackCalls += 1;
      return { ok: false, method: "mock", screenLocked: false, error: "still unlocked" };
    },
  });

  try {
    const res = await mgr.recoverStaleMarkerIfNeeded({ reason: "server_startup_stale_marker" });
    assert.equal(res.ok, false);
    assert.equal(fallbackCalls, 1);
    assert.equal(fs.existsSync(markerPath), true, "marker must remain when lock is unconfirmed");
  } finally {
    mgr.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LockedUseManager.recoverStaleMarkerIfNeeded relocks unlocked stale marker and silently clears already-locked marker", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-recover-"));
  const markerPath = path.join(tmpDir, "state", "locked-use-active.json");
  const writeMarker = () => {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({ v: 1, active: true, source: "native", sessionUuid: "s_rec", ticketConsumed: true }), "utf8");
  };

  let connected = false;
  let screenLocked = false;
  let lockedUseActive = false;
  let osScreenLocked = true;
  let fallbackCalls = 0;
  const relockReasons = [];

  const mockWs = {
    isNativeConnected: () => connected,
    getNativeDisplayState: () =>
      connected ? { screenLocked, lockedUseActive, stateReported: true, updatedAt: Date.now() } : null,
    getLockedUseState: () => (connected ? { active: lockedUseActive, lockedUseActive, state: "idle", updatedAt: Date.now() } : null),
    pushLockedUseConfig: () => connected,
    sendLockedUseCommand: async (payload) => {
      if (payload.type === "locked_use_relock") {
        relockReasons.push(payload.reason);
        screenLocked = true;
        lockedUseActive = false;
        return { ok: true, lockedUseActive: false, screenLocked: true };
      }
      return { ok: true };
    },
  };

  const mgr = new LockedUseManager({
    config: { enabled: true },
    dataDir: tmpDir,
    wsServer: mockWs,
    platform: "darwin",
    checkScreenLockedFn: () => osScreenLocked,
    fallbackSystemLockFn: async () => {
      fallbackCalls += 1;
      osScreenLocked = true;
      return { ok: true, method: "mock", screenLocked: true };
    },
  });

  try {
    // 1. Offline + already locked -> silently clears marker without invoking fallback lock
    writeMarker();
    osScreenLocked = true;
    const r1 = await mgr.recoverStaleMarkerIfNeeded();
    assert.equal(r1.ok, true);
    assert.equal(r1.action, "cleared_already_locked");
    assert.equal(fallbackCalls, 0);
    assert.equal(fs.existsSync(markerPath), false);

    // 2. Offline + unlocked -> triggers fallback lock and clears marker
    writeMarker();
    osScreenLocked = false;
    const r2 = await mgr.recoverStaleMarkerIfNeeded();
    assert.equal(r2.ok, true);
    assert.equal(r2.action, "fallback_locked");
    assert.equal(fallbackCalls, 1);
    assert.equal(fs.existsSync(markerPath), false);

    // 3. Online + unlocked -> sends forceRelock("server_startup_stale_marker")
    writeMarker();
    connected = true;
    screenLocked = false;
    lockedUseActive = false;
    const r3 = await mgr.recoverStaleMarkerIfNeeded();
    assert.equal(r3.ok, true);
    assert.equal(r3.action, "relocked");
    assert.deepEqual(relockReasons, ["server_startup_stale_marker"]);
    assert.equal(fs.existsSync(markerPath), false);

    // 4. Online + already locked -> silently clears marker without sending relock
    writeMarker();
    screenLocked = true;
    const r4 = await mgr.recoverStaleMarkerIfNeeded();
    assert.equal(r4.ok, true);
    assert.equal(r4.action, "cleared_already_locked");
    assert.deepEqual(relockReasons, ["server_startup_stale_marker"]);
    assert.equal(fs.existsSync(markerPath), false);
  } finally {
    mgr.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("admin-server stop() calls forceRelock('server_shutdown') before closing WS, and POST /api/locked-use/relock passes through during unlocking", async () => {
  const env = makeTempAdminEnv({
    lockedUse: {
      enabled: true,
      autoUnlockForAutomations: true,
      autoUnlockForRemoteBrowser: true,
      autoUnlockForRemoteChat: false,
      curtainStyle: "black",
      maxSessionMinutes: 30,
      idleRelockMinutes: 5,
      ticketTtlSeconds: 10,
      relockOnTaskFinish: true,
      virtualDisplayFallback: false,
    },
  });

  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    lockedUsePlatform: "darwin",
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  const relockMsgs = [];
  const seen = new Set();

  const timer = setInterval(() => {
    if (!native) return;
    for (const msg of native.receivedMessages) {
      if (!msg.requestId || seen.has(msg.requestId)) continue;
      seen.add(msg.requestId);
      if (msg.type === "locked_use_relock") {
        relockMsgs.push(msg);
        native.sendJson({
          type: "locked_use_result",
          requestId: msg.requestId,
          ok: true,
          lockedUseActive: false,
          screenLocked: true,
          state: "idle",
        });
      }
    }
  }, 10);

  try {
    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    assert.equal(native.statusCode, 101);
    native.sendJson({
      type: "hello",
      screenLocked: true,
      lockedUseActive: false,
      keychainLocked: true,
    });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.stateReported === true);

    // Simulate native in unlocking state with NO local leases
    native.sendJson({
      type: "locked_use_state",
      active: false,
      state: "unlocking",
      screenLocked: true,
      sessionUuid: "sess-unlocking-1",
      ticketConsumed: true,
    });
    await waitForCondition(() => srv.lockedUseManager.getStatus().state === "unlocking");
    assert.equal(srv.lockedUseManager.getStatus().activeLeaseCount, 0);

    // POST /api/locked-use/relock must still forward locked_use_relock during unlocking with no leases
    const relockRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/relock",
      body: { reason: "abort_unlocking" },
    });
    assert.equal(relockRes.status, 200);
    assert.equal(relockMsgs.some((m) => m.reason === "abort_unlocking"), true);

    // Now transition native to active (no local leases) and verify admin.stop() sends server_shutdown BEFORE closing WS
    native.sendJson({
      type: "locked_use_state",
      active: true,
      state: "active",
      screenLocked: false,
      sessionUuid: "sess-shutdown-1",
      ticketConsumed: true,
    });
    await waitForCondition(() => srv.lockedUseManager.getStatus().lockedUseActive === true);
    const markerPath = path.join(env.tmpDir, "state", "locked-use-active.json");
    assert.equal(fs.existsSync(markerPath), true);
    const diskMarker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    assert.equal(diskMarker.sessionUuid, "sess-shutdown-1");
    assert.equal(diskMarker.ticketConsumed, true);

    await srv.stop();
    assert.equal(
      relockMsgs.some((m) => m.reason === "server_shutdown"),
      true,
      "admin.stop() must invoke forceRelock('server_shutdown') before closing WS",
    );
    assert.equal(fs.existsSync(markerPath), false, "shutdown relock confirmation must clear active marker");
  } finally {
    clearInterval(timer);
    native?.close();
    await srv.stop().catch(() => {});
    env.cleanup();
  }
});

test("cross-reboot sessionUuid guard skips locking and clears stale marker on mismatch, while locking on match, empty uuid, or active runtime state", async () => {
  assert.equal(typeof defaultGetMacConsoleSessionInfo, "function");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-session-uuid-"));
  const markerPath = path.join(tmpDir, "state", "locked-use-active.json");
  const writeMarker = (sessionUuid) => {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        v: 1,
        active: true,
        source: "native",
        leaseId: "l_old",
        reason: "stale",
        sessionUuid,
        pid: 4321,
        ticketConsumed: true,
        unlockedAt: 1700000000000,
        updatedAt: 1700000000000,
      }),
      "utf8",
    );
  };

  try {
    // 1. Direct fallbackLockWithVerification: mismatch skips lock and clears stale marker
    writeMarker("uuid-old-boot");
    let fbCalls = 0;
    const fbMismatch = await fallbackLockWithVerification({
      reason: "test_mismatch",
      markerPath,
      platform: "darwin",
      getSessionUuidFn: () => "uuid-new-boot",
      checkScreenLockedFn: () => false,
      fallbackSystemLockFn: async () => {
        fbCalls += 1;
        return { ok: true, method: "mock", screenLocked: true };
      },
    });
    assert.equal(fbMismatch.ok, true);
    assert.equal(fbMismatch.differentSession, true);
    assert.equal(fbMismatch.action, "cleared_different_session");
    assert.equal(fbMismatch.markerCleared, true);
    assert.equal(fbCalls, 0);
    assert.equal(fs.existsSync(markerPath), false);

    // 2. Direct fallbackLockWithVerification: matching sessionUuid locks normally
    writeMarker("uuid-same");
    const fbMatch = await fallbackLockWithVerification({
      reason: "test_match",
      markerPath,
      platform: "darwin",
      getSessionUuidFn: () => "uuid-same",
      checkScreenLockedFn: () => false,
      fallbackSystemLockFn: async () => {
        fbCalls += 1;
        return { ok: true, method: "mock", screenLocked: true };
      },
    });
    assert.equal(fbMatch.ok, true);
    assert.equal(fbMatch.differentSession, undefined);
    assert.equal(fbCalls, 1);
    assert.equal(fs.existsSync(markerPath), false);

    // 3. Direct fallbackLockWithVerification: empty marker sessionUuid locks normally
    writeMarker("");
    const fbEmpty = await fallbackLockWithVerification({
      reason: "test_empty",
      markerPath,
      platform: "darwin",
      getSessionUuidFn: () => "uuid-new-boot",
      checkScreenLockedFn: () => false,
      fallbackSystemLockFn: async () => {
        fbCalls += 1;
        return { ok: true, method: "mock", screenLocked: true };
      },
    });
    assert.equal(fbEmpty.ok, true);
    assert.equal(fbCalls, 2);
    assert.equal(fs.existsSync(markerPath), false);

    // 4. LockedUseManager.recoverStaleMarkerIfNeeded() offline & online mismatch clears marker without locking
    let connected = false;
    let lockedUseActive = false;
    let screenLocked = false;
    let mgrFallbackCalls = 0;
    const relockCalls = [];
    let currentSessionUuid = "uuid-new-boot";
    const mockWs = {
      isNativeConnected: () => connected,
      getNativeDisplayState: () =>
        connected ? { screenLocked, lockedUseActive, stateReported: true, updatedAt: Date.now() } : null,
      getLockedUseState: () =>
        connected ? { active: lockedUseActive, lockedUseActive, state: lockedUseActive ? "active" : "idle", updatedAt: Date.now() } : null,
      pushLockedUseConfig: () => connected,
      sendLockedUseCommand: async (payload) => {
        if (payload.type === "locked_use_relock") {
          relockCalls.push(payload.reason);
          screenLocked = true;
          lockedUseActive = false;
          return { ok: true, lockedUseActive: false, screenLocked: true };
        }
        return { ok: true };
      },
    };
    const mgr = new LockedUseManager({
      config: { enabled: true },
      dataDir: tmpDir,
      wsServer: mockWs,
      platform: "darwin",
      getSessionUuidFn: () => currentSessionUuid,
      checkScreenLockedFn: () => false,
      fallbackSystemLockFn: async () => {
        mgrFallbackCalls += 1;
        return { ok: true, method: "mock", screenLocked: true };
      },
    });
    try {
      // Offline stale marker with mismatched UUID
      writeMarker("uuid-old-boot");
      const rOff = await mgr.recoverStaleMarkerIfNeeded();
      assert.equal(rOff.ok, true);
      assert.equal(rOff.differentSession, true);
      assert.equal(rOff.action, "cleared_different_session");
      assert.equal(mgrFallbackCalls, 0);
      assert.equal(fs.existsSync(markerPath), false);

      // Online inactive stale marker with mismatched UUID
      connected = true;
      lockedUseActive = false;
      screenLocked = false;
      writeMarker("uuid-old-boot");
      const rOnInactive = await mgr.recoverStaleMarkerIfNeeded();
      assert.equal(rOnInactive.ok, true);
      assert.equal(rOnInactive.differentSession, true);
      assert.equal(rOnInactive.action, "cleared_different_session");
      assert.equal(relockCalls.length, 0);
      assert.equal(fs.existsSync(markerPath), false);

      // Online ACTIVE lockedUseActive=true with mismatched UUID MUST still relock (never skip!)
      lockedUseActive = true;
      screenLocked = false;
      writeMarker("uuid-old-boot");
      const rOnActive = await mgr.recoverStaleMarkerIfNeeded();
      assert.equal(rOnActive.ok, true);
      assert.equal(rOnActive.action, "relocked");
      assert.equal(relockCalls.length, 1);
      assert.equal(fs.existsSync(markerPath), false);

      // Disconnect triggered purely by stale marker (not _wasLockedUseActive) with mismatched UUID skips lock
      connected = false;
      lockedUseActive = false;
      writeMarker("uuid-old-boot");
      const rForceStale = await mgr.forceRelock("stale_cleanup");
      assert.equal(rForceStale.ok, true);
      assert.equal(rForceStale.differentSession, true);
      assert.equal(mgrFallbackCalls, 0);
      assert.equal(fs.existsSync(markerPath), false);

      // Same UUID offline triggers fallback lock normally
      currentSessionUuid = "uuid-same";
      writeMarker("uuid-same");
      const rSame = await mgr.recoverStaleMarkerIfNeeded();
      assert.equal(rSame.ok, true);
      assert.equal(rSame.action, "fallback_locked");
      assert.equal(mgrFallbackCalls, 1);
      assert.equal(fs.existsSync(markerPath), false);
    } finally {
      mgr.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("QA regressions: acquireLease does not race with unlocking stale-marker recovery, and releaseLease never falsely reports relocked=true", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-qa-regress-"));
  const markerPath = path.join(tmpDir, "state", "locked-use-active.json");
  const writeMarker = () => {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        v: 1,
        active: true,
        source: "native",
        leaseId: "old_lease",
        reason: "stale",
        sessionUuid: "sess-same",
        pid: 1234,
        ticketConsumed: true,
        unlockedAt: 1700000000000,
        updatedAt: 1700000000000,
      }),
      "utf8",
    );
  };

  try {
    // 1. QA P2 race regression: acquireLease with stale marker + stateReported=false receives mid-flight unlocking(screenLocked=false)
    writeMarker();
    const commands = [];
    let stateReported = false;
    let screenLocked = false;
    let lockedUseActive = false;
    let phase = "idle";
    let osLocked = false;
    let fallbackCalls = 0;
    let releaseMode = "unconfirmed_fail"; // "unconfirmed_fail" | "ok_unlocked_fb_ok" | "fail_manual_fb_ok"
    let mgr;

    const mockWs = {
      isNativeConnected: () => true,
      getNativeDisplayState: () => ({ screenLocked, lockedUseActive, stateReported, updatedAt: Date.now() }),
      getLockedUseState: () => ({
        active: lockedUseActive,
        lockedUseActive,
        state: phase,
        updatedAt: Date.now(),
      }),
      pushLockedUseConfig: () => true,
      sendLockedUseCommand: async (payload) => {
        commands.push(`${payload.type}:${payload.leaseId || payload.reason || ""}`);
        if (payload.type === "locked_use_unlock") {
          // Simulate native emitting unlocking(screenLocked:false) mid-flight before returning unlock ack
          stateReported = true;
          screenLocked = false;
          lockedUseActive = false;
          phase = "unlocking";
          mgr.handleNativeStateUpdate();
          await new Promise((r) => setTimeout(r, 15));
          screenLocked = false;
          lockedUseActive = true;
          phase = "active";
          return { ok: true, lockedUseActive: true, screenLocked: false };
        }
        if (payload.type === "locked_use_release") {
          if (releaseMode === "unconfirmed_fail") {
            return { ok: true, lockedUseActive: false, screenLocked: false };
          }
          if (releaseMode === "ok_unlocked_fb_ok") {
            return { ok: true, lockedUseActive: false, screenLocked: false };
          }
          if (releaseMode === "fail_manual_fb_ok") {
            return { ok: false, statusCode: 503, code: "NATIVE_BUSY", error: "busy" };
          }
        }
        if (payload.type === "locked_use_relock") {
          screenLocked = true;
          lockedUseActive = false;
          phase = "idle";
          return { ok: true, lockedUseActive: false, screenLocked: true };
        }
        return { ok: true };
      },
    };

    mgr = new LockedUseManager({
      config: { enabled: true, relockOnTaskFinish: true },
      dataDir: tmpDir,
      wsServer: mockWs,
      platform: "darwin",
      getSessionUuidFn: () => "sess-same",
      checkScreenLockedFn: () => osLocked,
      fallbackSystemLockFn: async () => {
        fallbackCalls += 1;
        if (releaseMode === "unconfirmed_fail") {
          return { ok: false, method: "mock", screenLocked: false, error: "still unlocked" };
        }
        osLocked = true;
        return { ok: true, method: "mock", screenLocked: true };
      },
    });

    try {
      const acq = await mgr.acquireLease({ leaseId: "qa", source: "automation" });
      assert.equal(acq.ok, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mgr.getStatus().activeLeaseCount, 1, "new lease must NOT be immediately relocked by stale recovery");
      assert.deepEqual(commands, ["locked_use_unlock:qa"]);

      // 2. QA P2 releaseLease regression: ok:true with screenLocked:false & failed fallback -> ok:false, relocked:false, marker kept
      releaseMode = "unconfirmed_fail";
      osLocked = false;
      const relUnconfirmed = await mgr.releaseLease("qa", { relockNow: true, reason: "manual_release" });
      assert.equal(relUnconfirmed.ok, false);
      assert.equal(relUnconfirmed.relocked, false);
      assert.equal(fallbackCalls, 1);
      assert.equal(fs.existsSync(markerPath), true);

      // 3. releaseLease ok:true with screenLocked:false -> fallback locks & confirms -> relocked:true, marker cleared
      await mgr.acquireLease({ leaseId: "qa2", source: "automation" });
      releaseMode = "ok_unlocked_fb_ok";
      osLocked = false;
      const relFbOk = await mgr.releaseLease("qa2", { relockNow: true, reason: "manual_release" });
      assert.equal(relFbOk.ok, true);
      assert.equal(relFbOk.relocked, true);
      assert.equal(fallbackCalls, 2);
      assert.equal(fs.existsSync(markerPath), false);

      // 4. releaseLease ok:false on manual_release (not just lease_expired) -> triggers fallback lock & clears marker
      await mgr.acquireLease({ leaseId: "qa3", source: "automation" });
      releaseMode = "fail_manual_fb_ok";
      osLocked = false;
      const relManualFail = await mgr.releaseLease("qa3", { relockNow: true, reason: "manual_release" });
      assert.equal(relManualFail.ok, true);
      assert.equal(relManualFail.relocked, true);
      assert.equal(fallbackCalls, 3);
      assert.equal(fs.existsSync(markerPath), false);
    } finally {
      mgr.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("humanTakeoverCooldownSeconds config, isHumanTakeoverRelockReason, cooldown gate, _opQueue race, expiry, and already_unlocked", async () => {
  // 1. Config normalization & validation
  assert.equal(DEFAULT_LOCKED_USE_CONFIG.humanTakeoverCooldownSeconds, 60);
  assert.equal(normalizeLockedUseConfig({ humanTakeoverCooldownSeconds: -5 }).humanTakeoverCooldownSeconds, 0);
  assert.equal(normalizeLockedUseConfig({ humanTakeoverCooldownSeconds: 999 }).humanTakeoverCooldownSeconds, 600);
  assert.equal(normalizeLockedUseConfig({ humanTakeoverCooldownSeconds: 0 }).humanTakeoverCooldownSeconds, 0);
  assert.equal(validateLockedUseConfigPatch({ humanTakeoverCooldownSeconds: -1 }).ok, false);
  assert.equal(validateLockedUseConfigPatch({ humanTakeoverCooldownSeconds: 601 }).ok, false);
  assert.equal(validateLockedUseConfigPatch({ humanTakeoverCooldownSeconds: 0 }).ok, true);
  assert.equal(validateLockedUseConfigPatch({ humanTakeoverCooldownSeconds: 600 }).ok, true);
  assert.equal(validateLockedUseConfigPatch({ humanTakeoverCooldownSeconds: 90 }).config.humanTakeoverCooldownSeconds, 90);

  // 2. Pure reason classifier
  for (const r of [
    "physical_input_10",
    "physical_mouse_moved",
    "  PHYSICAL_KEYBOARD  ",
    "manual_relock",
    "lock_mac",
    "remote_soft_lock_command",
    "remote_locked_use_relock",
  ]) {
    assert.equal(isHumanTakeoverRelockReason(r), true, `expected human takeover reason: ${r}`);
  }
  for (const r of [
    "",
    null,
    "remote_browser_idle",
    "lease_expired",
    "max_session_timeout_5m",
    "idle_relock_timeout_300s",
    "viewer_closed",
    "automation_finished",
    "app_ctl_stop",
    "server_shutdown",
    "startup_recovery_stale_marker",
    "backend_ws_disconnected",
    "config_disabled",
    "emergency",
    "manual_test",
  ]) {
    assert.equal(isHumanTakeoverRelockReason(r), false, `expected system relock reason: ${r}`);
  }

  // 3. Cooldown gate, native sync, non-extending heartbeats, expiry, manual bypass, and already_unlocked
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-cooldown-"));
  const markerPath = path.join(tmpDir, "state", "locked-use-active.json");
  try {
    let nowMs = 1_700_000_000_000;
    let screenLocked = true;
    let lockedUseActive = false;
    let phase = "idle";
    let lastRelockReason = "";
    let nativeCooldownUntil = null;
    let nativeCooldownReason = "";
    let nativeInCooldown = null;
    let unlockMode = "normal"; // "normal" | "already_unlocked"
    let gateRelease = null;
    const sent = [];

    const mockWs = {
      isNativeConnected: () => true,
      getNativeDisplayState: () => ({ screenLocked, lockedUseActive, stateReported: true, updatedAt: nowMs }),
      getLockedUseState: () => ({
        active: lockedUseActive,
        lockedUseActive,
        state: phase,
        lastRelockReason,
        cooldownUntil: nativeCooldownUntil,
        cooldownReason: nativeCooldownReason,
        inHumanTakeoverCooldown: nativeInCooldown,
        updatedAt: nowMs,
      }),
      pushLockedUseConfig: () => true,
      sendLockedUseCommand: async (payload) => {
        sent.push(payload);
        if (payload.type === "locked_use_unlock") {
          if (gateRelease) {
            await gateRelease;
          }
          if (unlockMode === "already_unlocked") {
            screenLocked = false;
            lockedUseActive = false;
            phase = "idle";
            return { ok: true, code: "already_unlocked", screenLocked: false, lockedUseActive: false, state: "idle" };
          }
          screenLocked = false;
          lockedUseActive = true;
          phase = "active";
          return { ok: true, screenLocked: false, lockedUseActive: true, state: "active" };
        }
        if (payload.type === "locked_use_relock") {
          screenLocked = true;
          lockedUseActive = false;
          phase = "idle";
          lastRelockReason = payload.reason;
          return { ok: true, screenLocked: true, lockedUseActive: false, state: "idle" };
        }
        if (payload.type === "locked_use_release") {
          if (payload.relockNow) {
            screenLocked = true;
            lockedUseActive = false;
            phase = "idle";
            lastRelockReason = payload.reason;
          }
          return { ok: true, screenLocked, lockedUseActive, state: phase };
        }
        return { ok: true };
      },
    };

    const mgr = new LockedUseManager({
      config: { enabled: true, humanTakeoverCooldownSeconds: 60 },
      dataDir: tmpDir,
      wsServer: mockWs,
      now: () => nowMs,
    });

    try {
      // 3a. physical_input_10 without native cooldownUntil activates local 60s cooldown
      lastRelockReason = "physical_input_10";
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.isInHumanTakeoverCooldown(), true);
      assert.equal(mgr.getStatus().cooldownUntil, nowMs + 60_000);
      assert.equal(mgr.getStatus().cooldownRemainingMs, 60_000);
      assert.equal(mgr.getStatus().cooldownReason, "physical_input_10");
      assert.equal(mgr.getStatusSummary().inHumanTakeoverCooldown, true);
      assert.equal(mgr.getStatusSummary().cooldownUntil, nowMs + 60_000);
      assert.equal(mgr.getStatusSummary().cooldownReason, "physical_input_10");

      // All automatic sources rejected with 409 HUMAN_TAKEOVER_COOLDOWN and zero unlock commands
      for (const src of ["remote_browser", "automation", "remote_chat"]) {
        const denied = await mgr.acquireLease({ source: src, reason: `auto ${src}` });
        assert.equal(denied.ok, false);
        assert.equal(denied.statusCode, 409);
        assert.equal(denied.code, "HUMAN_TAKEOVER_COOLDOWN");
        assert.equal(denied.cooldownUntil, nowMs + 60_000);
        assert.equal(denied.cooldownReason, "physical_input_10");
      }
      assert.equal(sent.filter((m) => m.type === "locked_use_unlock").length, 0);
      assert.equal(mgr.getStatus().activeLeaseCount, 0);
      assert.equal(fs.existsSync(markerPath), false);

      // Heartbeat 10s later with same physical_input_10 must NOT extend cooldown
      nowMs += 10_000;
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.getStatus().cooldownUntil, 1_700_000_060_000);
      assert.equal(mgr.getStatus().cooldownRemainingMs, 50_000);

      // Native cooldownUntil later than local extends monotonically (never regresses)
      nativeCooldownUntil = nowMs + 75_000;
      nativeCooldownReason = "physical_mouse_moved";
      nativeInCooldown = true;
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.getStatus().cooldownUntil, nowMs + 75_000);
      nativeCooldownUntil = nowMs + 5_000;
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.getStatus().cooldownUntil, nowMs + 75_000);

      // Explicit manual unlock breaks through cooldown and passes allowDuringCooldown: true
      const manualRes = await mgr.acquireLease({ source: "manual", reason: "user override" });
      assert.equal(manualRes.ok, true);
      assert.equal(mgr.isInHumanTakeoverCooldown(), false);
      const lastUnlockMsg = sent.filter((m) => m.type === "locked_use_unlock").at(-1);
      assert.equal(lastUnlockMsg.allowDuringCooldown, true);
      await mgr.releaseLease(manualRes.leaseId, { relockNow: true, reason: "remote_browser_idle" });

      // 3b. System auto-relock reasons do NOT trigger cooldown
      nativeCooldownUntil = null;
      nativeCooldownReason = "";
      nativeInCooldown = null;
      for (const sysReason of ["remote_browser_idle", "lease_expired", "max_session_timeout_5m"]) {
        screenLocked = true;
        lockedUseActive = false;
        phase = "idle";
        lastRelockReason = sysReason;
        mgr.handleNativeStateUpdate();
        assert.equal(mgr.isInHumanTakeoverCooldown(), false, `system reason must not trigger cooldown: ${sysReason}`);
      }
      const autoAfterSys = await mgr.acquireLease({ source: "automation", reason: "scheduled" });
      assert.equal(autoAfterSys.ok, true);
      await mgr.releaseLease(autoAfterSys.leaseId, { relockNow: true, reason: "automation_finished" });

      // 3c. Cooldown natural expiry restores auto-unlock (stale lastRelockReason must not re-arm)
      lastRelockReason = "physical_mouse_moved";
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.isInHumanTakeoverCooldown(), true);
      nowMs += 60_001;
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.isInHumanTakeoverCooldown(), false);
      const autoAfterExpiry = await mgr.acquireLease({ source: "remote_browser", reason: "post cooldown" });
      assert.equal(autoAfterExpiry.ok, true);
      await mgr.releaseLease(autoAfterExpiry.leaseId, { relockNow: true, reason: "remote_browser_idle" });

      // 3d. User manually unlocks desktop -> clears cooldown immediately
      lastRelockReason = "physical_input_10";
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.isInHumanTakeoverCooldown(), true);
      screenLocked = false;
      lockedUseActive = false;
      phase = "idle";
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.isInHumanTakeoverCooldown(), false);

      // 3e. Synchronous forceRelock("manual_relock") blocks already-queued eval inside _opQueue
      screenLocked = true;
      lockedUseActive = false;
      phase = "idle";
      lastRelockReason = "";
      let unblockQueue;
      gateRelease = new Promise((resolve) => {
        unblockQueue = resolve;
      });
      const unlocksBeforeRace = sent.filter((m) => m.type === "locked_use_unlock").length;
      const inFlight = mgr.acquireLease({ leaseId: "busy", source: "manual", reason: "hold queue" });
      await waitForCondition(() => sent.filter((m) => m.type === "locked_use_unlock").length === unlocksBeforeRace + 1);
      const queuedEval = mgr.acquireLease({ leaseId: "eval_after", source: "remote_browser", reason: "eval" });
      const relockPromise = mgr.forceRelock("manual_relock");
      // Must be active SYNCHRONOUSLY before _opQueue advances!
      assert.equal(mgr.isInHumanTakeoverCooldown(), true);
      assert.equal(mgr.getStatus().cooldownReason, "manual_relock");
      gateRelease = null;
      unblockQueue();
      const [busyRes, evalRes, relockRes] = await Promise.all([inFlight, queuedEval, relockPromise]);
      assert.equal(busyRes.ok, true);
      assert.equal(evalRes.ok, false);
      assert.equal(evalRes.statusCode, 409);
      assert.equal(evalRes.code, "HUMAN_TAKEOVER_COOLDOWN");
      assert.equal(relockRes.ok, true);
      assert.equal(
        sent.filter((m) => m.type === "locked_use_unlock").length,
        unlocksBeforeRace + 1,
        "queued eval behind busy op must be blocked by synchronous manual_relock cooldown",
      );

      // 3f. Native already_unlocked creates NO lease, NO marker, and clears cooldown
      screenLocked = true;
      lockedUseActive = false;
      phase = "idle";
      unlockMode = "already_unlocked";
      const alreadyRes = await mgr.acquireLease({
        leaseId: "should_not_exist",
        source: "remote_browser",
        allowDuringCooldown: true,
      });
      assert.equal(alreadyRes.ok, true);
      assert.equal(alreadyRes.leased, false);
      assert.equal(alreadyRes.alreadyUnlockedByUser, true);
      assert.equal(alreadyRes.leaseId, "");
      assert.equal(alreadyRes.reused, false);
      assert.equal(alreadyRes.activeLeaseCount, 0);
      assert.equal(mgr.getStatus().activeLeaseCount, 0);
      assert.equal(mgr.isInHumanTakeoverCooldown(), false);
      assert.equal(fs.existsSync(markerPath), false);

      // 3g. humanTakeoverCooldownSeconds: 0 clears active cooldown and disables automatic activation
      mgr.activateHumanTakeoverCooldown("manual_relock");
      assert.equal(mgr.isInHumanTakeoverCooldown(), true);
      mgr.applyConfig({ humanTakeoverCooldownSeconds: 0 });
      assert.equal(mgr.isInHumanTakeoverCooldown(), false);
      assert.equal(mgr.getStatus().cooldownUntil, null);
      assert.equal(mgr.getStatus().cooldownReason, "");
      screenLocked = true;
      lockedUseActive = false;
      phase = "idle";
      lastRelockReason = "physical_input_10";
      mgr.handleNativeStateUpdate();
      assert.equal(mgr.isInHumanTakeoverCooldown(), false);
      await mgr.forceRelock("manual_relock");
      assert.equal(mgr.isInHumanTakeoverCooldown(), false);
    } finally {
      mgr.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("autoUnlockForAgentGui defaults to true and validates strictly as boolean", () => {
  assert.equal(DEFAULT_LOCKED_USE_CONFIG.enabled, false);
  assert.equal(DEFAULT_LOCKED_USE_CONFIG.autoUnlockForAgentGui, true);
  assert.equal(normalizeLockedUseConfig(undefined).autoUnlockForAgentGui, true);
  assert.equal(normalizeLockedUseConfig({ autoUnlockForAgentGui: false }).autoUnlockForAgentGui, false);
  assert.equal(normalizeLockedUseConfig({ autoUnlockForAgentGui: "yes" }).autoUnlockForAgentGui, true);
  assert.equal(validateLockedUseConfigPatch({ autoUnlockForAgentGui: "yes" }).ok, false);
  assert.equal(validateLockedUseConfigPatch({ autoUnlockForAgentGui: false }).ok, true);
  assert.equal(
    validateLockedUseConfigPatch({ autoUnlockForAgentGui: false }, DEFAULT_LOCKED_USE_CONFIG).config.autoUnlockForAgentGui,
    false,
  );
  assert.equal(
    validateLockedUseConfigPatch({ autoUnlockForAgentGui: true }, { ...DEFAULT_LOCKED_USE_CONFIG, autoUnlockForAgentGui: false }).config.autoUnlockForAgentGui,
    true,
  );
});

test("locked-use-panel renders autoUnlockForAgentGui toggle in Calm Monochrome .toggle-row and persists changes via PUT", async () => {
  const mountEl = { innerHTML: "" };
  const bannerEl = {
    innerHTML: "",
    classes: new Set(["hidden"]),
    classList: {
      toggle(cls, force) {
        const next = force === undefined ? !this.classes.has(cls) : Boolean(force);
        if (next) this.classes.add(cls);
        else this.classes.delete(cls);
      },
    },
  };
  bannerEl.classList.classes = bannerEl.classes;
  const listeners = new Map();
  const savedPayloads = [];
  const fakeDoc = {
    readyState: "complete",
    getElementById: (id) =>
      id === "lockedUseSettingsMount" ? mountEl : id === "lockedUseActiveBanner" ? bannerEl : null,
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    querySelector: () => null,
  };
  const panel = loadUmdModule("src/ui/locked-use-panel.js", {
    document: fakeDoc,
    fetch: async (url, init = {}) => {
      if (url === "/api/locked-use/config" && init.method === "PUT") {
        const body = JSON.parse(init.body);
        savedPayloads.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true, config: body, status: { enabled: body.enabled, config: body } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  // Default checked
  panel.applyStatus({ enabled: false, nativeConnected: true, config: { enabled: false } });
  assert.match(
    mountEl.innerHTML,
    /<label class="toggle-row">\s*<input type="checkbox" data-lu-field="autoUnlockForAgentGui" checked \/>\s*<div class="toggle-title">Agent 桌面任务自动解锁<\/div>\s*<\/label>/,
  );
  assert.doesNotMatch(mountEl.innerHTML, /border-left\s*:\s*[2-9]px/i);

  // Explicit false renders unchecked and persists false
  panel.applyStatus({ enabled: true, nativeConnected: true, config: { enabled: true, autoUnlockForAgentGui: false } });
  assert.match(
    mountEl.innerHTML,
    /<input type="checkbox" data-lu-field="autoUnlockForAgentGui" \/>/,
  );
  await panel.saveConfig();
  assert.equal(savedPayloads.at(-1).autoUnlockForAgentGui, false);

  // Toggle back to true via DOM change listener and save
  for (const fn of listeners.get("change") || []) {
    fn({
      target: {
        type: "checkbox",
        checked: true,
        getAttribute: (k) => (k === "data-lu-field" ? "autoUnlockForAgentGui" : null),
      },
    });
  }
  await panel.saveConfig();
  assert.equal(savedPayloads.at(-1).autoUnlockForAgentGui, true);
});
