import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { createAdminServer } from "../src/admin-server.mjs";
import {
  NATIVE_BROWSER_STREAM_PATH,
  createBrowserStreamWsServer,
} from "../src/browser-stream-ws.mjs";
import { LockedUseManager } from "../src/locked-use-manager.mjs";
import { SESSION_COOKIE_NAME, hashPassword } from "../src/remote-auth.mjs";
import { WS_OPCODES, encodeWsFrame } from "../src/ws-codec.mjs";

function waitForCondition(predicate, { timeoutMs = 4000, intervalMs = 15 } = {}) {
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-lu-auto-unlock-"));
  fs.mkdirSync(path.join(tmpDir, "state"), { recursive: true });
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
    lockedUse: {
      enabled: true,
      autoUnlockForAutomations: true,
      autoUnlockForRemoteBrowser: true,
      autoUnlockForRemoteChat: false,
      relockOnTaskFinish: true,
      maxSessionMinutes: 30,
      idleRelockMinutes: 5,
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

function attachNativeAutoResponder(native, events) {
  const seen = new Set();
  const timer = setInterval(() => {
    for (let i = 0; i < native.receivedMessages.length; i += 1) {
      const msg = native.receivedMessages[i];
      if (msg.type === "soft_lock") {
        const key = `soft:${i}`;
        if (!seen.has(key)) {
          seen.add(key);
          events.push({ step: "soft_lock", action: msg.action });
        }
        continue;
      }
      if (!msg.requestId || seen.has(msg.requestId)) continue;
      seen.add(msg.requestId);
      if (msg.type === "locked_use_unlock") {
        events.push({ step: "unlock", leaseId: msg.leaseId, source: msg.source });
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
        events.push({ step: "release", leaseId: msg.leaseId, relockNow: msg.relockNow, reason: msg.reason });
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
        events.push({ step: "relock", reason: msg.reason });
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
  return () => clearInterval(timer);
}

test("stream connecting while lockedUseActive (unlocked by remote_browser_cmd) acquires remote_browser_stream and avoids premature relock", async () => {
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

  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    remoteBrowserLockedUseIdleMs: 120,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    browserStreamOptions: { autoStartDelayMs: 0 },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  let viewer = null;
  let stopResponder = null;

  try {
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
    const wsHeaders = { Cookie: cookieHeader, Origin: `http://127.0.0.1:${port}` };

    const chat = srv.collabChats.createChat({ title: "流租约不断档测试", autoStart: false });
    srv.browserBridge.dispatchCommand = async () => ({ ok: true, url: "https://example.com" });

    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    assert.equal(native.statusCode, 101);
    const events = [];
    stopResponder = attachNativeAutoResponder(native, events);

    native.sendJson({ type: "hello", screenLocked: true, lockedUseActive: false, keychainLocked: true });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);

    // 1. Browser command unlocks Mac and acquires remote_browser_cmd
    const cmdRes = await httpJson({
      port,
      method: "POST",
      reqPath: `/api/chats/${encodeURIComponent(chat.id)}/browser/command`,
      headers: authHeaders,
      body: { action: "state" },
    });
    assert.equal(cmdRes.status, 200);
    await waitForCondition(
      () =>
        srv.browserStreamWsServer.getNativeDisplayState()?.lockedUseActive === true &&
        srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === false,
    );
    assert.deepEqual(
      srv.lockedUseManager.getStatus().activeLeases.map((l) => l.leaseId),
      ["remote_browser_cmd"],
    );

    // 2. Connect viewer while screenLocked=false && lockedUseActive=true
    viewer = await connectRawWs({
      port,
      path: `/ws/chats/${encodeURIComponent(chat.id)}/browser-stream`,
      headers: wsHeaders,
    });
    assert.equal(viewer.statusCode, 101);
    await waitForCondition(() =>
      srv.lockedUseManager
        .getStatus()
        .activeLeases.some((l) => l.leaseId === "remote_browser_stream"),
    );
    assert.equal(
      events.filter((e) => e.step === "unlock").length,
      1,
      "stream lease must reuse existing locked-use session without issuing a second unlock ticket",
    );

    // 3. Wait past remoteBrowserLockedUseIdleMs: cmd lease expires, stream lease keeps Mac unlocked
    await waitForCondition(() => {
      const ids = srv.lockedUseManager.getStatus().activeLeases.map((l) => l.leaseId);
      return !ids.includes("remote_browser_cmd") && ids.includes("remote_browser_stream");
    });
    await delay(100);
    assert.equal(
      events.filter((e) => e.step === "release").length,
      0,
      "releasing idle remote_browser_cmd must NOT relock while remote_browser_stream is active",
    );
    assert.deepEqual(
      srv.lockedUseManager.getStatus().activeLeases.map((l) => l.leaseId),
      ["remote_browser_stream"],
    );

    // 4. Closing viewer releases remote_browser_stream and relocks cleanly
    viewer.close();
    viewer = null;
    await waitForCondition(() => events.some((e) => e.step === "release" && e.relockNow === true));
    assert.equal(srv.lockedUseManager.getStatus().activeLeaseCount, 0);
  } finally {
    stopResponder?.();
    viewer?.close();
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});

test("connected viewer sending resume, start, and interactions triggers onViewerChange auto-unlock (with unified 1500ms lock-screen throttle)", async () => {
  const viewerEvents = [];
  const wsServer = createBrowserStreamWsServer({
    autoStartDelayMs: 0,
    onViewerChange: (ev) => viewerEvents.push(ev),
  });
  const httpServer = http.createServer();
  wsServer.attachServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();

  let native = null;
  let viewer = null;
  try {
    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    assert.equal(native.statusCode, 101);
    native.sendJson({ type: "hello", screenLocked: false, lockedUseActive: false, keychainLocked: true });
    await waitForCondition(() => wsServer.getNativeDisplayState()?.screenLocked === false);

    viewer = await connectRawWs({ port, path: "/ws/chats/chat_demo/browser-stream" });
    assert.equal(viewer.statusCode, 101);
    await waitForCondition(() => viewerEvents.length === 1);
    assert.equal(viewerEvents[0].active, true);
    assert.equal(viewerEvents[0].reason, "viewer_connected");

    // Start once before screen locks so a subsequent identical `start` hits duplicate-start guard
    viewer.sendJson({ type: "start", target: "foreground", maxWidth: 960, quality: 0.65, inputMode: "appkit" });
    await waitForCondition(() => native.receivedMessages.some((m) => m.type === "start"));
    await delay(30);
    assert.equal(viewerEvents.length, 1, "unlocked idle state must not emit extra unlock events");

    // Cycle unlocked -> locked for each interaction type so every type fires immediately after a fresh lock
    const cases = [
      [{ type: "resume" }, "viewer_resume"],
      [{ type: "start", target: "foreground", maxWidth: 960, quality: 0.65, inputMode: "appkit" }, "viewer_start"],
      [{ type: "tap", nx: 0.5, ny: 0.5 }, "viewer_tap"],
      [{ type: "insert_text", text: "hi" }, "viewer_insert_text"],
      [{ type: "key", key: "Enter" }, "viewer_key"],
      [{ type: "nav", action: "reload" }, "viewer_nav"],
      [{ type: "scroll", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 120 }, "viewer_scroll"],
    ];
    for (const [payload, expectedReason] of cases) {
      native.sendJson({ type: "display_state", screenLocked: false, lockedUseActive: false });
      await waitForCondition(() => wsServer.getNativeDisplayState()?.screenLocked === false);
      native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
      await waitForCondition(() => wsServer.getNativeDisplayState()?.screenLocked === true);
      const before = viewerEvents.length;
      viewer.sendJson(payload);
      await waitForCondition(() => viewerEvents.length === before + 1);
      assert.equal(viewerEvents[before].reason, expectedReason);
    }

    // Unified 1500ms throttle while staying locked: burst of tap / resume / start / scroll / key emits only 1 notify
    native.sendJson({ type: "display_state", screenLocked: false, lockedUseActive: false });
    await waitForCondition(() => wsServer.getNativeDisplayState()?.screenLocked === false);
    native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
    await waitForCondition(() => wsServer.getNativeDisplayState()?.screenLocked === true);

    const beforeBurst = viewerEvents.length;
    viewer.sendJson({ type: "tap", nx: 0.5, ny: 0.5 });
    viewer.sendJson({ type: "tap", nx: 0.4, ny: 0.4 });
    viewer.sendJson({ type: "tap", nx: 0.3, ny: 0.3 });
    viewer.sendJson({ type: "resume" });
    viewer.sendJson({ type: "start", target: "foreground", maxWidth: 960, quality: 0.65, inputMode: "appkit" });
    viewer.sendJson({ type: "scroll", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 240 });
    viewer.sendJson({ type: "key", key: "Enter" });
    await waitForCondition(() => viewerEvents.length === beforeBurst + 1);
    await delay(80);
    assert.equal(
      viewerEvents.length,
      beforeBurst + 1,
      "burst interactions while screenLocked=true must be throttled to 1 notify per 1500ms",
    );
    assert.equal(viewerEvents[beforeBurst].reason, "viewer_tap");

    // Invalid tap payload must NOT trigger unlock
    native.sendJson({ type: "display_state", screenLocked: false, lockedUseActive: false });
    await waitForCondition(() => wsServer.getNativeDisplayState()?.screenLocked === false);
    native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
    await waitForCondition(() => wsServer.getNativeDisplayState()?.screenLocked === true);
    const beforeBadTap = viewerEvents.length;
    viewer.sendJson({ type: "tap", nx: "bad", ny: 0.5 });
    await waitForCondition(() => viewer.receivedMessages.some((m) => m.type === "error"));
    assert.equal(viewerEvents.length, beforeBadTap);
  } finally {
    viewer?.close();
    native?.close();
    wsServer.closeAll();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test("connected viewer sending resume/tap after screen lock directly auto-unlocks via admin-server without reconnecting", async () => {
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

  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    browserStreamOptions: { autoStartDelayMs: 0 },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  let viewer = null;
  let stopResponder = null;

  try {
    const loginRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/auth/login",
      body: { password },
    });
    const cookieHeader = (loginRes.headers["set-cookie"] || [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    const wsHeaders = { Cookie: cookieHeader, Origin: `http://127.0.0.1:${port}` };
    const chat = srv.collabChats.createChat({ title: "前台恢复直解测试", autoStart: false });

    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    const events = [];
    stopResponder = attachNativeAutoResponder(native, events);

    native.sendJson({ type: "hello", screenLocked: false, lockedUseActive: false, keychainLocked: true });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === false);

    viewer = await connectRawWs({
      port,
      path: `/ws/chats/${encodeURIComponent(chat.id)}/browser-stream`,
      headers: wsHeaders,
    });
    assert.equal(viewer.statusCode, 101);
    await delay(40);
    assert.equal(events.filter((e) => e.step === "unlock").length, 0);

    // Screen locks while viewer stays connected
    native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);

    // Viewer sends resume -> directly unlocks without reconnecting
    viewer.sendJson({ type: "resume" });
    await waitForCondition(() => events.filter((e) => e.step === "unlock").length === 1);
    await waitForCondition(() =>
      srv.lockedUseManager
        .getStatus()
        .activeLeases.some((l) => l.leaseId === "remote_browser_stream"),
    );

    // External lock again -> viewer tap directly re-unlocks
    native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
    await waitForCondition(() => srv.lockedUseManager.getStatus().activeLeaseCount === 0);
    viewer.sendJson({ type: "tap", nx: 0.4, ny: 0.6 });
    await waitForCondition(() => events.filter((e) => e.step === "unlock").length === 2);
  } finally {
    stopResponder?.();
    viewer?.close();
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});

test("soft_lock(lock_mac) releases leases and prevents accidental re-unlock until explicit unlock or fresh session", async () => {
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

  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    remoteBrowserLockedUseIdleMs: 5000,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    browserStreamOptions: { autoStartDelayMs: 0 },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  let viewer = null;
  let stopResponder = null;

  try {
    const loginRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/auth/login",
      body: { password },
    });
    const cookieHeader = (loginRes.headers["set-cookie"] || [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    const authHeaders = { Cookie: cookieHeader };
    const wsHeaders = { Cookie: cookieHeader, Origin: `http://127.0.0.1:${port}` };
    const chat = srv.collabChats.createChat({ title: "手动锁屏防误解测试", autoStart: false });
    srv.browserBridge.dispatchCommand = async () => ({ ok: true, url: "https://example.com" });

    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    const events = [];
    stopResponder = attachNativeAutoResponder(native, events);

    native.sendJson({ type: "hello", screenLocked: true, lockedUseActive: false, keychainLocked: true });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);

    // Acquire both remote_browser_cmd and remote_browser_stream
    await httpJson({
      port,
      method: "POST",
      reqPath: `/api/chats/${encodeURIComponent(chat.id)}/browser/command`,
      headers: authHeaders,
      body: { action: "state" },
    });
    viewer = await connectRawWs({
      port,
      path: `/ws/chats/${encodeURIComponent(chat.id)}/browser-stream`,
      headers: wsHeaders,
    });
    assert.equal(viewer.statusCode, 101);
    await waitForCondition(() => srv.lockedUseManager.getStatus().activeLeaseCount === 2);
    const unlocksBeforeLock = events.filter((e) => e.step === "unlock").length;
    assert.equal(unlocksBeforeLock, 1);

    // 1. Viewer sends soft_lock(lock_mac)
    viewer.sendJson({ type: "soft_lock", action: "lock_mac" });
    await waitForCondition(() => events.some((e) => e.step === "soft_lock" && e.action === "lock_mac"));
    await waitForCondition(() => srv.lockedUseManager.getStatus().activeLeaseCount === 0);
    assert.equal(srv.browserStreamWsServer.isAutoUnlockSuppressed(), true);

    // 2. Buffered viewer interactions BEFORE native confirms screenLocked=true must NOT re-unlock
    viewer.sendJson({ type: "resume" });
    viewer.sendJson({ type: "tap", nx: 0.5, ny: 0.5 });
    viewer.sendJson({ type: "scroll", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 120 });
    await delay(60);
    assert.equal(events.filter((e) => e.step === "unlock").length, unlocksBeforeLock);

    // 3. After native confirms screenLocked=true, interactions and REST browser commands STILL must NOT re-unlock
    native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);

    viewer.sendJson({ type: "start", target: "foreground" });
    viewer.sendJson({ type: "resume" });
    viewer.sendJson({ type: "tap", nx: 0.3, ny: 0.3 });
    await httpJson({
      port,
      method: "POST",
      reqPath: `/api/chats/${encodeURIComponent(chat.id)}/browser/command`,
      headers: authHeaders,
      body: { action: "state" },
    });
    await delay(60);
    assert.equal(
      events.filter((e) => e.step === "unlock").length,
      unlocksBeforeLock,
      "soft_lock(lock_mac) must suppress automatic re-unlock from viewer events and REST browser commands",
    );

    // 4. Explicit manual unlock clears suppression
    const unlockRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { source: "manual", reason: "user unlock" },
    });
    assert.equal(unlockRes.status, 200);
    await waitForCondition(() => srv.browserStreamWsServer.isAutoUnlockSuppressed() === false);

    // 5. REST soft-lock(lock_mac) also suppresses auto-unlock until explicit physical unlock
    const restLock = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/native-browser/soft-lock",
      headers: authHeaders,
      body: { action: "lock_mac" },
    });
    assert.equal(restLock.status, 200);
    await waitForCondition(() => srv.browserStreamWsServer.isAutoUnlockSuppressed() === true);
    native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);
    const unlocksAfterRestLock = events.filter((e) => e.step === "unlock").length;
    viewer.sendJson({ type: "tap", nx: 0.2, ny: 0.2 });
    await delay(50);
    assert.equal(events.filter((e) => e.step === "unlock").length, unlocksAfterRestLock);

    // Physical unlock on Mac clears suppression so a later lock auto-unlocks again
    native.sendJson({ type: "display_state", screenLocked: false, lockedUseActive: false });
    await waitForCondition(() => srv.browserStreamWsServer.isAutoUnlockSuppressed() === false);
    native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);
    viewer.sendJson({ type: "tap", nx: 0.2, ny: 0.2 });
    await waitForCondition(() => events.filter((e) => e.step === "unlock").length === unlocksAfterRestLock + 1);
  } finally {
    stopResponder?.();
    viewer?.close();
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});

test("LockedUseManager handles duplicate renewal and concise error messages without extra approvals", async () => {
  const unlockCalls = [];
  let screenLocked = true;
  let lockedUseActive = false;
  const wsServer = {
    isNativeConnected: () => true,
    getNativeDisplayState: () => ({ screenLocked, lockedUseActive, updatedAt: Date.now() }),
    getLockedUseState: () => ({
      active: lockedUseActive,
      lockedUseActive,
      state: lockedUseActive ? "active" : "idle",
      updatedAt: Date.now(),
    }),
    pushLockedUseConfig: () => true,
    sendLockedUseCommand: async (payload) => {
      unlockCalls.push(payload);
      screenLocked = false;
      lockedUseActive = true;
      return { ok: true, code: "already_active", lockedUseActive: true, screenLocked: false };
    },
  };

  const disabledMgr = new LockedUseManager({ config: { enabled: false }, wsServer });
  try {
    const res = await disabledMgr.acquireLease({ leaseId: "x" });
    assert.equal(res.ok, false);
    assert.equal(res.code, "LOCKED_USE_DISABLED");
    assert.equal(res.error, "Locked Use 未启用");
  } finally {
    disabledMgr.dispose();
  }

  const mgr = new LockedUseManager({ config: { enabled: true }, wsServer });
  try {
    const first = await mgr.acquireLease({ leaseId: "remote_browser_stream", source: "remote_browser" });
    const renewed = await mgr.acquireLease({ leaseId: "remote_browser_stream", source: "remote_browser", reason: "renew" });
    const shared = await mgr.acquireLease({ leaseId: "remote_browser_cmd", source: "remote_browser" });
    assert.equal(first.ok, true);
    assert.equal(renewed.ok, true);
    assert.equal(renewed.renewed, true);
    assert.equal(shared.ok, true);
    assert.equal(shared.reused, true);
    assert.equal(unlockCalls.length, 1);
    assert.equal(mgr.getStatus().activeLeaseCount, 2);
  } finally {
    mgr.dispose();
  }
});

test("POST /api/locked-use/relock sets suppression, clears cmd idle timer, blocks auto:true with 409, and allows manual auto:false unlock", async () => {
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

  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    remoteBrowserLockedUseIdleMs: 120,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    browserStreamOptions: { autoStartDelayMs: 0 },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  let viewer = null;
  let stopResponder = null;

  try {
    const loginRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/auth/login",
      body: { password },
    });
    const cookieHeader = (loginRes.headers["set-cookie"] || [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    const authHeaders = { Cookie: cookieHeader };
    const wsHeaders = { Cookie: cookieHeader, Origin: `http://127.0.0.1:${port}` };
    const chat = srv.collabChats.createChat({ title: "relock抑制回归测试", autoStart: false });
    srv.browserBridge.dispatchCommand = async () => ({ ok: true, url: "https://example.com" });

    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    const events = [];
    stopResponder = attachNativeAutoResponder(native, events);

    native.sendJson({ type: "hello", screenLocked: true, lockedUseActive: false, keychainLocked: true });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);

    // Acquire remote_browser_cmd (schedules 120ms idle timer) and connect viewer
    await httpJson({
      port,
      method: "POST",
      reqPath: `/api/chats/${encodeURIComponent(chat.id)}/browser/command`,
      headers: authHeaders,
      body: { action: "state" },
    });
    viewer = await connectRawWs({
      port,
      path: `/ws/chats/${encodeURIComponent(chat.id)}/browser-stream`,
      headers: wsHeaders,
    });
    assert.equal(viewer.statusCode, 101);
    await waitForCondition(() => srv.lockedUseManager.getStatus().activeLeaseCount === 2);

    // 1. POST /api/locked-use/relock sets suppression immediately and clears idle timer
    const relockRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/relock",
      headers: authHeaders,
      body: { reason: "manual_relock" },
    });
    assert.equal(relockRes.status, 200);
    assert.equal(srv.browserStreamWsServer.isAutoUnlockSuppressed(), true);
    assert.equal(srv.lockedUseManager.getStatus().activeLeaseCount, 0);

    // Wait past remoteBrowserLockedUseIdleMs: no stray idle release command should fire
    const releasesBeforeWait = events.filter((e) => e.step === "release").length;
    await delay(180);
    assert.equal(events.filter((e) => e.step === "release").length, releasesBeforeWait);

    // 2. While suppressed, auto:true remote_browser unlock returns 409 AUTO_UNLOCK_SUPPRESSED without unlocking
    const unlocksBefore = events.filter((e) => e.step === "unlock").length;
    const autoDenied = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: true, source: "remote_browser", reason: "auto retry" },
    });
    assert.equal(autoDenied.status, 409);
    assert.equal(autoDenied.json.code, "AUTO_UNLOCK_SUPPRESSED");
    assert.equal(autoDenied.json.error, "已手动锁定 Mac");
    assert.ok(autoDenied.json.status);
    assert.equal(events.filter((e) => e.step === "unlock").length, unlocksBefore);

    // Viewer resume/tap also suppressed
    viewer.sendJson({ type: "resume" });
    viewer.sendJson({ type: "tap", nx: 0.5, ny: 0.5 });
    await delay(50);
    assert.equal(events.filter((e) => e.step === "unlock").length, unlocksBefore);

    // 3. Explicit manual unlock (auto: false) clears suppression and unlocks normally
    const manualRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: false, source: "manual", reason: "manual unlock" },
    });
    assert.equal(manualRes.status, 200);
    assert.equal(manualRes.json.ok, true);
    assert.equal(srv.browserStreamWsServer.isAutoUnlockSuppressed(), false);
    assert.equal(events.filter((e) => e.step === "unlock").length, unlocksBefore + 1);
  } finally {
    stopResponder?.();
    viewer?.close();
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});

test("POST /api/locked-use/unlock blocks auto:true when autoUnlockForRemoteBrowser=false (403) with zero unlock calls", async () => {
  const password = "test-password-123";
  const env = makeTempAdminEnv({
    lockedUse: {
      enabled: true,
      autoUnlockForAutomations: true,
      autoUnlockForRemoteBrowser: false,
      autoUnlockForRemoteChat: false,
      relockOnTaskFinish: true,
      maxSessionMinutes: 30,
      idleRelockMinutes: 5,
    },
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

  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    browserStreamOptions: { autoStartDelayMs: 0 },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  let stopResponder = null;

  try {
    const loginRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/auth/login",
      body: { password },
    });
    const cookieHeader = (loginRes.headers["set-cookie"] || [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    const authHeaders = { Cookie: cookieHeader };

    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    const events = [];
    stopResponder = attachNativeAutoResponder(native, events);
    native.sendJson({ type: "hello", screenLocked: true, lockedUseActive: false, keychainLocked: true });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);

    const autoBlocked = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: true, source: "remote_browser", reason: "auto unlock attempt" },
    });
    assert.equal(autoBlocked.status, 403);
    assert.equal(autoBlocked.json.code, "AUTO_UNLOCK_DISABLED");
    assert.equal(autoBlocked.json.error, "远程浏览器自动解锁已关闭");
    assert.ok(autoBlocked.json.status);
    assert.equal(events.filter((e) => e.step === "unlock").length, 0);

    // Manual unlock still works even when autoUnlockForRemoteBrowser is false
    const manualAllowed = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: false, source: "manual", reason: "manual override" },
    });
    assert.equal(manualAllowed.status, 200);
    assert.equal(events.filter((e) => e.step === "unlock").length, 1);
  } finally {
    stopResponder?.();
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});

test("mergeNativeLockedUseState clears stale lastError when lockedUseActive becomes true without explicit non-empty error", async () => {
  const wsServer = createBrowserStreamWsServer({ autoStartDelayMs: 0 });
  const httpServer = http.createServer();
  wsServer.attachServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();

  let native = null;
  try {
    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    assert.equal(native.statusCode, 101);

    // Seed stale error while inactive
    native.sendJson({
      type: "locked_use_state",
      active: false,
      state: "error",
      lastError: "旧的解锁超时错误",
    });
    await waitForCondition(() => wsServer.getLockedUseState()?.lastError === "旧的解锁超时错误");

    // Partial update while still inactive must keep lastError
    native.sendJson({ type: "locked_use_state", active: false, state: "idle" });
    await waitForCondition(() => wsServer.getLockedUseState()?.state === "idle");
    assert.equal(wsServer.getLockedUseState().lastError, "旧的解锁超时错误");

    // Transition to active without lastError/error must clear stale lastError
    native.sendJson({ type: "locked_use_state", active: true, state: "active" });
    await waitForCondition(
      () => wsServer.getLockedUseState()?.lockedUseActive === true && wsServer.getLockedUseState()?.lastError === "",
    );

    // Explicit non-empty lastError while active is preserved
    native.sendJson({
      type: "locked_use_state",
      active: true,
      state: "active",
      lastError: "非致命告警",
    });
    await waitForCondition(() => wsServer.getLockedUseState()?.lastError === "非致命告警");

    // Subsequent whitespace-only lastError while active clears back to ""
    native.sendJson({
      type: "locked_use_state",
      active: true,
      state: "active",
      lastError: "   ",
    });
    await waitForCondition(() => wsServer.getLockedUseState()?.lastError === "");
  } finally {
    native?.close();
    wsServer.closeAll();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test("physical takeover cooldown blocks remote_browser, automation, remote_chat, and auto:true unlock; manual unlock overrides", async () => {
  const password = "test-password-123";
  const env = makeTempAdminEnv({
    lockedUse: {
      enabled: true,
      autoUnlockForAutomations: true,
      autoUnlockForRemoteBrowser: true,
      autoUnlockForRemoteChat: true,
      relockOnTaskFinish: true,
      maxSessionMinutes: 30,
      idleRelockMinutes: 5,
      humanTakeoverCooldownSeconds: 60,
    },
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

  let taskRunCount = 0;
  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    remoteBrowserLockedUseIdleMs: 120,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    browserStreamOptions: { autoStartDelayMs: 0 },
    executeAutomationTask: async () => {
      taskRunCount += 1;
      return { ok: true, summary: "done" };
    },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  let stopResponder = null;

  try {
    const loginRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/auth/login",
      body: { password },
    });
    const cookieHeader = (loginRes.headers["set-cookie"] || [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    const authHeaders = { Cookie: cookieHeader };
    const chat = srv.collabChats.createChat({ title: "冷却拦截端到端测试", autoStart: false });
    srv.browserBridge.dispatchCommand = async () => ({ ok: true, url: "https://example.com" });

    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    const events = [];
    stopResponder = attachNativeAutoResponder(native, events);
    native.sendJson({
      type: "locked_use_state",
      screenLocked: true,
      lockedUseActive: false,
      state: "idle",
      lastRelockReason: "physical_input_10",
    });
    await waitForCondition(() => srv.lockedUseManager.isInHumanTakeoverCooldown() === true);
    assert.equal(srv.lockedUseManager.getStatus().cooldownReason, "physical_input_10");

    // 1. Remote browser eval must NOT unlock
    await httpJson({
      port,
      method: "POST",
      reqPath: `/api/chats/${encodeURIComponent(chat.id)}/browser/command`,
      headers: authHeaders,
      body: { action: "eval", params: { expression: "1+1" } },
    });

    // 2. Automation task runs without unlocking
    const createdAuto = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/automations",
      headers: authHeaders,
      body: {
        name: "冷却期自动化",
        prompt: "ping",
        scheduleType: "interval",
        intervalMinutes: 60,
        enabled: false,
      },
    });
    assert.equal(createdAuto.status, 201);
    const runRes = await httpJson({
      port,
      method: "POST",
      reqPath: `/api/automations/${encodeURIComponent(createdAuto.json.task.id)}/run`,
      headers: authHeaders,
      body: {},
    });
    assert.equal(runRes.status, 200);
    await waitForCondition(() => taskRunCount === 1);

    // 3. Authenticated remote chat message must NOT unlock
    const origSendOwner = srv.collabChats.sendOwnerMessage.bind(srv.collabChats);
    srv.collabChats.sendOwnerMessage = async () => ({ ok: true, chat: srv.collabChats.getChat(chat.id) });
    try {
      const msgRes = await httpJson({
        port,
        method: "POST",
        reqPath: `/api/chats/${encodeURIComponent(chat.id)}/messages`,
        headers: authHeaders,
        body: { text: "hello" },
      });
      assert.equal(msgRes.status, 200);
    } finally {
      srv.collabChats.sendOwnerMessage = origSendOwner;
    }

    // 4. POST /api/locked-use/unlock with auto: true returns 409 HUMAN_TAKEOVER_COOLDOWN
    for (const src of ["remote_browser", "automation", "remote_chat"]) {
      const denied = await httpJson({
        port,
        method: "POST",
        reqPath: "/api/locked-use/unlock",
        headers: authHeaders,
        body: { auto: true, source: src, reason: `auto ${src}` },
      });
      assert.equal(denied.status, 409);
      assert.equal(denied.json.code, "HUMAN_TAKEOVER_COOLDOWN");
      assert.ok(denied.json.cooldownUntil > Date.now());
      assert.equal(denied.json.cooldownReason, "physical_input_10");
    }
    assert.equal(events.filter((e) => e.step === "unlock").length, 0);

    // 5. Explicit manual unlock overrides cooldown and forwards allowDuringCooldown: true
    const manualRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: false, source: "manual", reason: "manual override" },
    });
    assert.equal(manualRes.status, 200);
    assert.equal(srv.lockedUseManager.isInHumanTakeoverCooldown(), false);
    const unlockCmd = native.receivedMessages.find((m) => m.type === "locked_use_unlock");
    assert.ok(unlockCmd);
    assert.equal(unlockCmd.allowDuringCooldown, true);

    // 6. POST /api/locked-use/relock (manual_relock) also activates cooldown on lockedUseManager
    const relockRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/relock",
      headers: authHeaders,
      body: { reason: "manual_relock" },
    });
    assert.equal(relockRes.status, 200);
    assert.equal(srv.lockedUseManager.isInHumanTakeoverCooldown(), true);
    assert.equal(srv.lockedUseManager.getStatus().cooldownReason, "manual_relock");

    // remote_browser auto:true keeps AUTO_UNLOCK_SUPPRESSED (with cooldown metadata); automation gets HUMAN_TAKEOVER_COOLDOWN
    const rbDenied = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: true, source: "remote_browser" },
    });
    assert.equal(rbDenied.status, 409);
    assert.equal(rbDenied.json.code, "AUTO_UNLOCK_SUPPRESSED");
    assert.ok(rbDenied.json.cooldownUntil > Date.now());

    const autoDenied = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: true, source: "automation" },
    });
    assert.equal(autoDenied.status, 409);
    assert.equal(autoDenied.json.code, "HUMAN_TAKEOVER_COOLDOWN");
  } finally {
    stopResponder?.();
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});

test("already_unlocked from native prevents lease creation, idle relock timer, and finally-relock across browser, automation, remote_chat, and REST unlock", async () => {
  const password = "test-password-123";
  const env = makeTempAdminEnv({
    lockedUse: {
      enabled: true,
      autoUnlockForAutomations: true,
      autoUnlockForRemoteBrowser: true,
      autoUnlockForRemoteChat: true,
      relockOnTaskFinish: true,
      maxSessionMinutes: 30,
      idleRelockMinutes: 5,
      humanTakeoverCooldownSeconds: 60,
    },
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

  let taskRunCount = 0;
  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    remoteBrowserLockedUseIdleMs: 80,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    browserStreamOptions: { autoStartDelayMs: 0 },
    executeAutomationTask: async () => {
      taskRunCount += 1;
      return { ok: true, summary: "done" };
    },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  let stopTimer = null;

  try {
    const loginRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/auth/login",
      body: { password },
    });
    const cookieHeader = (loginRes.headers["set-cookie"] || [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    const authHeaders = { Cookie: cookieHeader };
    const chat = srv.collabChats.createChat({ title: "手动已解锁不反锁测试", autoStart: false });
    srv.browserBridge.dispatchCommand = async () => ({ ok: true, url: "https://example.com" });

    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    const seen = new Set();
    const events = [];
    stopTimer = setInterval(() => {
      for (const msg of native.receivedMessages) {
        if (!msg.requestId || seen.has(msg.requestId)) continue;
        seen.add(msg.requestId);
        events.push({ type: msg.type, source: msg.source || "" });
        if (msg.type === "locked_use_unlock") {
          native.sendJson({
            type: "locked_use_result",
            requestId: msg.requestId,
            ok: true,
            code: "already_unlocked",
            screenLocked: false,
            lockedUseActive: false,
            state: "idle",
          });
        }
      }
    }, 10);

    const resetLocked = async () => {
      native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
      await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);
    };

    // 1. Remote browser eval hitting already_unlocked -> no lease, no idle release
    await resetLocked();
    const cmdRes = await httpJson({
      port,
      method: "POST",
      reqPath: `/api/chats/${encodeURIComponent(chat.id)}/browser/command`,
      headers: authHeaders,
      body: { action: "eval", params: { expression: "1" } },
    });
    assert.equal(cmdRes.status, 200);
    assert.equal(srv.lockedUseManager.getStatus().activeLeaseCount, 0);
    await delay(140);
    assert.equal(events.filter((e) => e.type === "locked_use_release").length, 0);

    // 2. Automation task hitting already_unlocked -> no finally release
    await resetLocked();
    const createdAuto = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/automations",
      headers: authHeaders,
      body: {
        name: "手动已解锁自动化",
        prompt: "ping",
        scheduleType: "interval",
        intervalMinutes: 60,
        enabled: false,
      },
    });
    assert.equal(createdAuto.status, 201);
    const runRes = await httpJson({
      port,
      method: "POST",
      reqPath: `/api/automations/${encodeURIComponent(createdAuto.json.task.id)}/run`,
      headers: authHeaders,
      body: {},
    });
    assert.equal(runRes.status, 200);
    await waitForCondition(() => taskRunCount === 1);
    assert.equal(srv.lockedUseManager.getStatus().activeLeaseCount, 0);
    assert.equal(events.filter((e) => e.type === "locked_use_release").length, 0);

    // 3. Remote chat hitting already_unlocked -> no finally release
    await resetLocked();
    const origSendOwner = srv.collabChats.sendOwnerMessage.bind(srv.collabChats);
    srv.collabChats.sendOwnerMessage = async () => ({ ok: true, chat: srv.collabChats.getChat(chat.id) });
    try {
      const msgRes = await httpJson({
        port,
        method: "POST",
        reqPath: `/api/chats/${encodeURIComponent(chat.id)}/messages`,
        headers: authHeaders,
        body: { text: "ping" },
      });
      assert.equal(msgRes.status, 200);
    } finally {
      srv.collabChats.sendOwnerMessage = origSendOwner;
    }
    assert.equal(srv.lockedUseManager.getStatus().activeLeaseCount, 0);
    assert.equal(events.filter((e) => e.type === "locked_use_release").length, 0);

    // 4. REST manual unlock hitting already_unlocked -> leased: false, alreadyUnlockedByUser: true
    await resetLocked();
    const unlockRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: false, source: "manual" },
    });
    assert.equal(unlockRes.status, 200);
    assert.equal(unlockRes.json.leased, false);
    assert.equal(unlockRes.json.alreadyUnlockedByUser, true);
    assert.equal(unlockRes.json.leaseId, "");
    assert.equal(srv.lockedUseManager.getStatus().activeLeaseCount, 0);
    assert.equal(events.filter((e) => e.type === "locked_use_release").length, 0);
  } finally {
    if (stopTimer) clearInterval(stopTimer);
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});

test("QA regressions adv1 & adv2: setting humanTakeoverCooldownSeconds=0 clears active cooldown, and lowercase human_takeover_cooldown normalizes to 409 and syncs cooldown immediately", async () => {
  const password = "test-password-123";
  const env = makeTempAdminEnv({
    lockedUse: {
      enabled: true,
      autoUnlockForAutomations: true,
      autoUnlockForRemoteBrowser: true,
      autoUnlockForRemoteChat: true,
      relockOnTaskFinish: true,
      maxSessionMinutes: 30,
      idleRelockMinutes: 5,
      humanTakeoverCooldownSeconds: 60,
    },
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

  const srv = createAdminServer({
    rootDir: env.tmpDir,
    configPath: env.configPath,
    port: 0,
    host: "127.0.0.1",
    disableLocalPlugins: true,
    lockedUseFallbackSystemLock: async () => ({ ok: true, method: "mock", screenLocked: true }),
    lockedUseCheckScreenLocked: () => true,
    browserStreamOptions: { autoStartDelayMs: 0 },
  });

  await srv.start();
  const { port } = srv.server.address();
  let native = null;
  let stopTimer = null;

  try {
    const loginRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/auth/login",
      body: { password },
    });
    const cookieHeader = (loginRes.headers["set-cookie"] || [])
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    const authHeaders = { Cookie: cookieHeader };

    native = await connectRawWs({ port, path: NATIVE_BROWSER_STREAM_PATH });
    const seen = new Set();
    let nativeUnlockHits = 0;
    let respondWithCooldown = true;
    const reportedCooldownUntil = Date.now() + 58_000;

    stopTimer = setInterval(() => {
      for (const msg of native.receivedMessages) {
        if (!msg.requestId || seen.has(msg.requestId)) continue;
        seen.add(msg.requestId);
        if (msg.type === "locked_use_unlock") {
          nativeUnlockHits += 1;
          if (respondWithCooldown) {
            // Mirror Swift (macos/main.swift): emitState() with cooldown, then emitResult() with lowercase code
            native.sendJson({
              type: "locked_use_state",
              screenLocked: true,
              lockedUseActive: false,
              state: "idle",
              lastRelockReason: "physical_input_10",
              cooldownUntil: reportedCooldownUntil,
              cooldownRemainingMs: 58_000,
              cooldownReason: "physical_input_10",
              inHumanTakeoverCooldown: true,
            });
            native.sendJson({
              type: "locked_use_result",
              requestId: msg.requestId,
              ok: false,
              code: "human_takeover_cooldown",
              error: "检测到人工接管/手动锁屏，冷却期内（剩余 58s）暂停自动解锁",
            });
          } else {
            native.sendJson({
              type: "locked_use_result",
              requestId: msg.requestId,
              ok: true,
              lockedUseActive: true,
              screenLocked: false,
              state: "active",
            });
          }
        }
      }
    }, 10);

    native.sendJson({ type: "hello", screenLocked: true, lockedUseActive: false, state: "idle" });
    await waitForCondition(() => srv.browserStreamWsServer.getNativeDisplayState()?.screenLocked === true);

    // adv2: 1st auto-unlock races into native and receives lowercase "human_takeover_cooldown"
    const first = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: true, source: "automation", reason: "race attempt 1" },
    });
    assert.equal(first.status, 409);
    assert.equal(first.json.code, "HUMAN_TAKEOVER_COOLDOWN");
    assert.equal(first.json.cooldownUntil, reportedCooldownUntil);
    assert.equal(first.json.cooldownReason, "physical_input_10");
    assert.equal(first.json.status.inHumanTakeoverCooldown, true);
    assert.equal(srv.lockedUseManager.isInHumanTakeoverCooldown(), true);
    assert.equal(nativeUnlockHits, 1);

    // 2nd auto-unlock must be blocked locally by Node without hitting native again
    const second = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: true, source: "automation", reason: "race attempt 2" },
    });
    assert.equal(second.status, 409);
    assert.equal(second.json.code, "HUMAN_TAKEOVER_COOLDOWN");
    assert.equal(nativeUnlockHits, 1, "2nd auto-unlock must not penetrate Node to native after adv2 sync");

    // adv1: PUT /api/locked-use/config with humanTakeoverCooldownSeconds: 0 clears active cooldown immediately
    const putRes = await httpJson({
      port,
      method: "PUT",
      reqPath: "/api/locked-use/config",
      headers: authHeaders,
      body: { humanTakeoverCooldownSeconds: 0 },
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.json.config.humanTakeoverCooldownSeconds, 0);
    assert.equal(putRes.json.status.inHumanTakeoverCooldown, false);
    assert.equal(putRes.json.status.cooldownUntil, null);
    assert.equal(putRes.json.status.cooldownReason, "");
    assert.equal(srv.lockedUseManager.isInHumanTakeoverCooldown(), false);

    // Auto-unlock succeeds immediately after disabling cooldown
    respondWithCooldown = false;
    const third = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      headers: authHeaders,
      body: { auto: true, source: "automation", reason: "after disabling cooldown" },
    });
    assert.equal(third.status, 200);
    assert.equal(third.json.ok, true);
    assert.equal(nativeUnlockHits, 2);
  } finally {
    if (stopTimer) clearInterval(stopTimer);
    native?.close();
    await srv.stop();
    env.cleanup();
  }
});
