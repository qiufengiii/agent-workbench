import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createAdminServer } from "../src/admin-server.mjs";
import { SESSION_COOKIE_NAME, hashPassword } from "../src/remote-auth.mjs";
import {
  WS_OPCODES,
  WsConnection,
  computeAcceptKey,
  encodeWsFrame,
  writeHttpRejection,
} from "../src/ws-codec.mjs";
import {
  BROWSER_STREAM_CLOSE_CODES,
  createBrowserStreamWsServer,
  encodeBrowserStreamBinaryFrame,
  parseBrowserStreamBinaryFrame,
  validateSoftLockPayload,
} from "../src/browser-stream-ws.mjs";

function waitForCondition(predicate, { timeoutMs = 6000, intervalMs = 20 } = {}) {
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
    const receivedFrames = [];
    const receivedMessages = [];
    const receivedBinary = [];
    let rawHeaderBuf = Buffer.alloc(0);
    let handshakeDone = false;
    let rxChunks = [];
    let rxTotalBytes = 0;
    let closed = false;
    let closeCode = null;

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
        const fin = (b0 & 0x80) !== 0;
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
        receivedFrames.push({ fin, opcode, masked, payload });
        if (opcode === WS_OPCODES.TEXT) {
          try {
            receivedMessages.push(JSON.parse(payload.toString("utf8")));
          } catch {
            receivedMessages.push({ _raw: payload.toString("utf8") });
          }
        } else if (opcode === WS_OPCODES.BINARY) {
          receivedBinary.push(payload);
        } else if (opcode === WS_OPCODES.CLOSE) {
          closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        }
      }
      if (offset < rxBuf.length) {
        const rem = offset === 0 ? rxBuf : Buffer.from(rxBuf.subarray(offset));
        rxChunks = [rem];
        rxTotalBytes = rem.length;
      }
    };

    const client = {
      socket,
      key,
      statusCode: 0,
      responseHeaders: {},
      receivedFrames,
      receivedMessages,
      receivedBinary,
      get closeCode() {
        return closeCode;
      },
      get closed() {
        return closed;
      },
      sendFrame(opcode, payload = Buffer.alloc(0), { fin = true, masked = true } = {}) {
        const maskKey = masked ? crypto.randomBytes(4) : null;
        socket.write(encodeWsFrame(opcode, payload, { fin, maskKey }));
      },
      sendJson(obj) {
        this.sendFrame(WS_OPCODES.TEXT, Buffer.from(JSON.stringify(obj), "utf8"));
      },
      sendBinary(buf, opts = {}) {
        this.sendFrame(WS_OPCODES.BINARY, buf, opts);
      },
      close(code = 1000) {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code, 0);
        try {
          this.sendFrame(WS_OPCODES.CLOSE, payload);
        } catch {}
        try {
          socket.end();
        } catch {}
      },
    };

    socket.on("close", () => {
      closed = true;
    });
    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
    });

    socket.on("connect", () => {
      const mergedHeaders = {
        Host: `127.0.0.1:${port}`,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        ...headers,
      };
      const lines = [`GET ${reqPath} HTTP/1.1`];
      for (const [k, v] of Object.entries(mergedHeaders)) {
        if (v !== undefined && v !== null) lines.push(`${k}: ${v}`);
      }
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    });

    socket.on("data", (chunk) => {
      if (!handshakeDone) {
        rawHeaderBuf = Buffer.concat([rawHeaderBuf, chunk]);
        const idx = rawHeaderBuf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        handshakeDone = true;
        const headerText = rawHeaderBuf.subarray(0, idx).toString("latin1");
        const rest = rawHeaderBuf.subarray(idx + 4);
        const [statusLine, ...hdrLines] = headerText.split("\r\n");
        const m = statusLine.match(/^HTTP\/1\.1\s+(\d+)/);
        client.statusCode = m ? Number(m[1]) : 0;
        for (const line of hdrLines) {
          const colon = line.indexOf(":");
          if (colon > 0) {
            client.responseHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
          }
        }
        if (client.statusCode === 101 && rest.length > 0) {
          parseServerFrames(rest);
        }
        resolve(client);
      } else {
        parseServerFrames(chunk);
      }
    });
  });
}

test("binary frame codec: encode/parse preserves JSON metadata and exact raw JPEG bytes", () => {
  const meta = {
    streamId: "bstream_test_1",
    seq: 42,
    width: 960,
    height: 600,
    viewportWidth: 1440,
    viewportHeight: 900,
    target: "foreground",
    tabId: "tab_abc",
    url: "https://example.com/app",
    title: "Example App",
    loading: false,
    canGoBack: true,
    canGoForward: false,
    ts: 1730000000000,
  };
  // JPEG SOI..EOI + random payload bytes
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    crypto.randomBytes(1024),
    Buffer.from([0xff, 0xd9]),
  ]);

  const encoded = encodeBrowserStreamBinaryFrame(meta, jpeg);
  const parsed = parseBrowserStreamBinaryFrame(encoded);
  assert.ok(parsed);
  assert.deepEqual(parsed.meta, meta);
  assert.equal(parsed.jpegByteLength, jpeg.length);
  assert.ok(encoded.subarray(parsed.jpegOffset).equals(jpeg));

  // Malformed frames return null safely
  assert.equal(parseBrowserStreamBinaryFrame(Buffer.alloc(2)), null);
  const badLen = Buffer.alloc(8);
  badLen.writeUInt32BE(999, 0);
  assert.equal(parseBrowserStreamBinaryFrame(badLen), null);

  // Soft-lock validation helper
  assert.deepEqual(validateSoftLockPayload({ action: "enter", style: "wallpaper", autoLockMinutes: 10 }), {
    ok: true,
    command: { action: "enter", style: "wallpaper", autoLockMinutes: 10 },
  });
  assert.equal(validateSoftLockPayload({ action: "invalid" }).ok, false);
  assert.equal(validateSoftLockPayload({ action: "enter", style: "rainbow" }).ok, false);
  assert.equal(validateSoftLockPayload({ action: "enter", autoLockMinutes: -5 }).ok, false);
});

test("browser-stream-ws: binary passthrough (incl. >1MiB frame), control sanitization, preemption, disconnected_by_host, and native offline", async () => {
  const wsServer = createBrowserStreamWsServer({
    pingIntervalMs: 0,
    idleTimeoutMs: 60_000,
    autoStartDelayMs: 120,
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wsServer.attachServer(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. Viewer connects while Mac is offline -> immediately receives native_offline status
    const offlineViewer = await connectRawWs({
      port,
      path: "/ws/chats/chat_demo/browser-stream?target=foreground",
    });
    assert.equal(offlineViewer.statusCode, 101);
    assert.equal(offlineViewer.responseHeaders["sec-websocket-accept"], computeAcceptKey(offlineViewer.key));
    const offlineMsg = await waitForCondition(() =>
      offlineViewer.receivedMessages.find((m) => m.type === "status" && m.state === "native_offline"),
    );
    assert.ok(offlineMsg.message.includes("未连接"));
    offlineViewer.close(1000);
    await waitForCondition(() => !wsServer.getActiveSessionSummary());

    // 2. Native Mac connects over loopback and reports hello display_state
    const native = await connectRawWs({ port, path: "/ws/native-browser/stream" });
    assert.equal(native.statusCode, 101);
    assert.equal(wsServer.isNativeConnected(), true);

    native.sendJson({
      type: "hello",
      screenLocked: false,
      displayAsleep: false,
      softLockActive: false,
      softLockStyle: "black",
      accessibilityGranted: true,
      windowMinimized: false,
    });
    await waitForCondition(() => wsServer.getNativeDisplayState()?.accessibilityGranted === true);

    // 3. Viewer 1 connects -> receives initial display_state, sends explicit start + sanitized controls
    const viewer1 = await connectRawWs({
      port,
      path: "/ws/chats/chat_alpha/browser-stream?target=background&tabId=tab_bg_1",
    });
    assert.equal(viewer1.statusCode, 101);
    const initDisplay = await waitForCondition(() =>
      viewer1.receivedMessages.find((m) => m.type === "display_state"),
    );
    assert.equal(initDisplay.accessibilityGranted, true);
    const streamId1 = initDisplay.streamId;
    assert.ok(streamId1);

    // Viewer sends explicit start with out-of-range values and spoofed chatId/streamId
    viewer1.sendJson({
      type: "start",
      chatId: "chat_SPOOFED",
      streamId: "stream_SPOOFED",
      target: "background",
      tabId: "tab_bg_2",
      maxWidth: 4096, // should clamp to 1280
      quality: 0.99, // should clamp to 0.85
      inputMode: "cgevent",
    });
    const startAtNative = await waitForCondition(() => native.receivedMessages.find((m) => m.type === "start"));
    assert.equal(startAtNative.streamId, streamId1);
    assert.equal(startAtNative.chatId, "chat_alpha");
    assert.equal(startAtNative.target, "background");
    assert.equal(startAtNative.tabId, "tab_bg_2");
    assert.equal(startAtNative.maxWidth, 1280);
    assert.equal(startAtNative.quality, 0.85);
    assert.equal(startAtNative.inputMode, "cgevent");

    // 4. Binary frame passthrough including >1.5 MiB JPEG payload (zero re-encoding) + stale streamId drop
    const bigJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      crypto.randomBytes(1500 * 1024),
      Buffer.from([0xff, 0xd9]),
    ]);
    const validFrame = encodeBrowserStreamBinaryFrame(
      {
        streamId: streamId1,
        seq: 1,
        width: 1280,
        height: 800,
        viewportWidth: 1280,
        viewportHeight: 800,
        target: "background",
        tabId: "tab_bg_2",
        url: "https://example.org",
        title: "Demo",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        ts: Date.now(),
      },
      bigJpeg,
    );
    const staleFrame = encodeBrowserStreamBinaryFrame(
      { streamId: "stream_stale_old", seq: 999 },
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    );
    native.sendBinary(staleFrame);
    native.sendBinary(validFrame);

    await waitForCondition(() => viewer1.receivedBinary.length === 1);
    assert.ok(viewer1.receivedBinary[0].equals(validFrame), "binary frame must pass through byte-for-byte");

    // 5. Control messages clamping, whitelisting, ping/pong, and anti-spoofing
    viewer1.sendJson({ type: "ping" });
    await waitForCondition(() => viewer1.receivedMessages.some((m) => m.type === "pong"));

    viewer1.sendJson({ type: "tap", chatId: "evil", nx: 1.8, ny: -0.4, button: "right", clicks: 2 });
    viewer1.sendJson({ type: "scroll", nx: 0.5, ny: 0.5, deltaX: -99999, deltaY: 99999 });
    viewer1.sendJson({ type: "insert_text", text: "你好世界" });
    viewer1.sendJson({ type: "insert_text", text: "x".repeat(4097) }); // rejected
    viewer1.sendJson({ type: "key", key: "Enter", modifiers: ["meta", "shift", "meta"] });
    viewer1.sendJson({ type: "key", key: "rm -rf /", modifiers: ["meta"] }); // rejected
    viewer1.sendJson({ type: "key", key: "a", modifiers: ["super_evil"] }); // rejected
    viewer1.sendJson({ type: "nav", action: "goto", url: "file:///etc/passwd" }); // rejected
    viewer1.sendJson({ type: "nav", action: "goto", url: "https://example.com/next" });
    viewer1.sendJson({ type: "soft_lock", action: "enter", style: "wallpaper", autoLockMinutes: 15 });
    viewer1.sendJson({ type: "ack", seq: 1 });
    viewer1.sendJson({ type: "pause" });
    viewer1.sendJson({ type: "resume" });

    await waitForCondition(() => native.receivedMessages.some((m) => m.type === "resume"));

    const tapMsg = native.receivedMessages.find((m) => m.type === "tap");
    assert.deepEqual(tapMsg, {
      type: "tap",
      streamId: streamId1,
      chatId: "chat_alpha",
      nx: 1,
      ny: 0,
      button: "right",
      clicks: 2,
    });
    const scrollMsg = native.receivedMessages.find((m) => m.type === "scroll");
    assert.equal(scrollMsg.deltaX, -4000);
    assert.equal(scrollMsg.deltaY, 4000);
    const insertMsgs = native.receivedMessages.filter((m) => m.type === "insert_text");
    assert.equal(insertMsgs.length, 1);
    assert.equal(insertMsgs[0].text, "你好世界");
    const keyMsgs = native.receivedMessages.filter((m) => m.type === "key");
    assert.equal(keyMsgs.length, 1);
    assert.deepEqual(keyMsgs[0].modifiers, ["meta", "shift"]);
    const navMsgs = native.receivedMessages.filter((m) => m.type === "nav");
    assert.equal(navMsgs.length, 1);
    assert.equal(navMsgs[0].url, "https://example.com/next");
    const lockMsg = native.receivedMessages.find((m) => m.type === "soft_lock");
    assert.equal(lockMsg.action, "enter");
    assert.equal(lockMsg.style, "wallpaper");
    assert.equal(lockMsg.autoLockMinutes, 15);
    assert.ok(native.receivedMessages.some((m) => m.type === "ack" && m.seq === 1));
    assert.ok(native.receivedMessages.some((m) => m.type === "pause" && m.streamId === streamId1));

    // Rejected commands returned structured errors to viewer
    await waitForCondition(() => viewer1.receivedMessages.filter((m) => m.type === "error").length >= 4);

    // 6. Single-controller preemption: Viewer 2 takes over from Viewer 1
    const viewer2 = await connectRawWs({
      port,
      path: "/ws/chats/chat_beta/browser-stream?target=foreground",
    });
    assert.equal(viewer2.statusCode, 101);

    // Viewer 1 receives preempted status + 4001 close code; Mac receives stop for streamId1
    await waitForCondition(() =>
      viewer1.receivedMessages.some((m) => m.type === "status" && m.state === "preempted"),
    );
    await waitForCondition(() => viewer1.closeCode === BROWSER_STREAM_CLOSE_CODES.PREEMPTED);
    await waitForCondition(() => native.receivedMessages.some((m) => m.type === "stop" && m.streamId === streamId1));

    const v2Display = await waitForCondition(() =>
      viewer2.receivedMessages.find((m) => m.type === "display_state"),
    );
    const streamId2 = v2Display.streamId;
    assert.notEqual(streamId2, streamId1);

    // Auto-start triggers if viewer2 does not send explicit start within autoStartDelayMs
    const autoStartAtNative = await waitForCondition(() =>
      native.receivedMessages.find((m) => m.type === "start" && m.streamId === streamId2),
    );
    assert.equal(autoStartAtNative.chatId, "chat_beta");
    assert.equal(autoStartAtNative.target, "foreground");
    assert.equal(autoStartAtNative.maxWidth, 960);
    assert.equal(autoStartAtNative.quality, 0.65);
    assert.equal(autoStartAtNative.inputMode, "appkit");

    // 7. disconnected_by_host from Mac forwards status and closes viewer with 4003
    native.sendJson({
      type: "status",
      streamId: streamId2,
      state: "disconnected_by_host",
      message: "Mac 端已断开远程控制",
    });
    await waitForCondition(() =>
      viewer2.receivedMessages.some((m) => m.type === "status" && m.state === "disconnected_by_host"),
    );
    await waitForCondition(() => viewer2.closeCode === BROWSER_STREAM_CLOSE_CODES.DISCONNECTED_BY_HOST);
    await waitForCondition(() => wsServer.getActiveSessionSummary() === null);

    // 8. Mac disconnects while Viewer 3 is connected -> viewer receives native_offline status
    const viewer3 = await connectRawWs({
      port,
      path: "/ws/chats/chat_gamma/browser-stream",
    });
    assert.equal(viewer3.statusCode, 101);
    await waitForCondition(() => viewer3.receivedMessages.some((m) => m.type === "display_state"));

    native.close(1000);
    await waitForCondition(() => wsServer.isNativeConnected() === false);
    assert.equal(wsServer.getNativeDisplayState(), null);
    const dropNotice = await waitForCondition(() =>
      viewer3.receivedMessages.find((m) => m.type === "status" && m.state === "native_offline"),
    );
    assert.ok(dropNotice.message.includes("已断开"));

    viewer3.close(1000);
    await waitForCondition(() => wsServer.getActiveSessionSummary() === null);
  } finally {
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("browser-stream-ws: idle timeout disconnects with 4002; ack/ping do not extend idle timer while tap does", async () => {
  const wsServer = createBrowserStreamWsServer({
    pingIntervalMs: 0,
    idleTimeoutMs: 180,
    autoStartDelayMs: 0,
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wsServer.attachServer(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const native = await connectRawWs({ port, path: "/ws/native-browser/stream" });
    assert.equal(native.statusCode, 101);

    // Part A: Sending tap extends lifetime beyond initial 180ms
    const viewerActive = await connectRawWs({ port, path: "/ws/chats/chat_idle_1/browser-stream" });
    const disp1 = await waitForCondition(() => viewerActive.receivedMessages.find((m) => m.type === "display_state"));
    await new Promise((r) => setTimeout(r, 95));
    viewerActive.sendJson({ type: "tap", nx: 0.25, ny: 0.75 });
    await new Promise((r) => setTimeout(r, 110));
    // Still alive at ~205ms because tap reset the 180ms timer at 95ms
    assert.equal(viewerActive.closed, false);
    assert.equal(viewerActive.closeCode, null);

    // Now stop sending active events and only send ack/ping -> must still time out!
    const ackInterval = setInterval(() => {
      if (!viewerActive.closed) {
        viewerActive.sendJson({ type: "ack", seq: 7 });
        viewerActive.sendJson({ type: "ping" });
      }
    }, 45);
    try {
      await waitForCondition(
        () => viewerActive.receivedMessages.some((m) => m.type === "status" && m.state === "idle_timeout"),
        { timeoutMs: 1500 },
      );
      await waitForCondition(() => viewerActive.closeCode === BROWSER_STREAM_CLOSE_CODES.IDLE_TIMEOUT);
      await waitForCondition(() =>
        native.receivedMessages.some((m) => m.type === "stop" && m.streamId === disp1.streamId),
      );
    } finally {
      clearInterval(ackInterval);
    }

    native.close(1000);
  } finally {
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("browser-stream-ws: Drop-Oldest backpressure drops binary frames when viewer write backlog exceeds threshold", async () => {
  // Capture server-side viewer socket so we can simulate >2 MiB TCP write queue deterministically
  let serverViewerSocket = null;
  const wsServer = createBrowserStreamWsServer({
    pingIntervalMs: 0,
    idleTimeoutMs: 60_000,
    autoStartDelayMs: 0,
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req, socket, head) => {
    if (String(req.url || "").includes("/browser-stream")) {
      serverViewerSocket = socket;
    }
    wsServer.handleUpgrade(req, socket, head);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const native = await connectRawWs({ port, path: "/ws/native-browser/stream" });
    const viewer = await connectRawWs({ port, path: "/ws/chats/chat_bp/browser-stream" });
    const disp = await waitForCondition(() => viewer.receivedMessages.find((m) => m.type === "display_state"));
    const streamId = disp.streamId;
    assert.ok(serverViewerSocket);

    // Frame 1 passes normally when backlog is 0
    const frame1 = encodeBrowserStreamBinaryFrame({ streamId, seq: 1 }, Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]));
    native.sendBinary(frame1);
    await waitForCondition(() => viewer.receivedBinary.length === 1);

    // Simulate > 2 MiB socket backlog on serverViewerSocket
    let simulatedBacklog = 2 * 1024 * 1024 + 512;
    Object.defineProperty(serverViewerSocket, "writableLength", {
      configurable: true,
      get: () => simulatedBacklog,
    });

    const frame2 = encodeBrowserStreamBinaryFrame({ streamId, seq: 2 }, Buffer.from([0xff, 0xd8, 0x02, 0xff, 0xd9]));
    const frame3 = encodeBrowserStreamBinaryFrame({ streamId, seq: 3 }, Buffer.from([0xff, 0xd8, 0x03, 0xff, 0xd9]));
    native.sendBinary(frame2);
    native.sendBinary(frame3);
    await waitForCondition(() => wsServer.getStats().droppedFrames === 2);
    assert.equal(viewer.receivedBinary.length, 1, "congested frames must be dropped, not queued");
    assert.equal(viewer.closed, false, "viewer connection must stay open during Drop-Oldest backpressure");

    // Once backlog drains below 2 MiB, fresh frames resume forwarding
    simulatedBacklog = 1024;
    const frame4 = encodeBrowserStreamBinaryFrame({ streamId, seq: 4 }, Buffer.from([0xff, 0xd8, 0x04, 0xff, 0xd9]));
    native.sendBinary(frame4);
    await waitForCondition(() => viewer.receivedBinary.length === 2);
    const parsedLatest = parseBrowserStreamBinaryFrame(viewer.receivedBinary[1]);
    assert.equal(parsedLatest.meta.seq, 4);

    viewer.close(1000);
    native.close(1000);
  } finally {
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("admin-server integration: loopback isolation, remote auth/CSRF, session revocation, /api/status, SSE broadcast, and /api/native-browser/soft-lock", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-admin-bstream-"));
  const workDir = path.join(tmpDir, "workspace");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      remoteAccess: {
        enabled: true,
        allowLoopbackWithoutAuth: true,
        passwordHash: hashPassword("bstream-pass-42"),
        tunnelPort: 0,
      },
    }),
    "utf8",
  );

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    tunnelPort: 1,
    tunnelBindPort: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    browserStreamOptions: {
      pingIntervalMs: 0,
      autoStartDelayMs: 0,
    },
  });

  t.after(async () => {
    await admin.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const started = await admin.start();
  const base = `http://127.0.0.1:${started.port}`;
  const tunnelBase = `http://127.0.0.1:${started.tunnelPort}`;
  assert.ok(started.tunnelPort > 0, "force-auth tunnel listener must be active");

  // Create a real chat via API
  const chatResp = await fetch(`${base}/api/chats`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ title: "Browser Stream Integration Chat", defaultCwd: workDir }),
  });
  assert.equal(chatResp.status, 201);
  const chatJson = await chatResp.json();
  const chatId = chatJson.chat?.id || chatJson.id;
  assert.ok(chatId);

  const viewerWsPath = `/ws/chats/${encodeURIComponent(chatId)}/browser-stream?target=foreground&tabId=tab_main`;
  const sessionA = admin.remoteAuth.createSession({ ip: "203.0.113.10", userAgent: "mobile-a" });
  const sessionB = admin.remoteAuth.createSession({ ip: "203.0.113.11", userAgent: "mobile-b" });

  // 1. Strict loopback isolation on /ws/native-browser/stream
  // 1a. Tunnel listener MUST reject with 403 even with valid Bearer or Cookie
  const nativeViaTunnelBearer = await connectRawWs({
    port: started.tunnelPort,
    path: "/ws/native-browser/stream",
    headers: { Authorization: `Bearer ${sessionA.token}` },
  });
  assert.equal(nativeViaTunnelBearer.statusCode, 403);
  nativeViaTunnelBearer.socket.destroy();

  const nativeViaTunnelCookie = await connectRawWs({
    port: started.tunnelPort,
    path: "/ws/native-browser/stream",
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${sessionA.token}`,
      Origin: tunnelBase,
    },
  });
  assert.equal(nativeViaTunnelCookie.statusCode, 403);
  nativeViaTunnelCookie.socket.destroy();

  // 1b. Main port with proxy header or non-loopback Host MUST reject with 403
  const nativeSpoofedXff = await connectRawWs({
    port: started.port,
    path: "/ws/native-browser/stream",
    headers: { "X-Forwarded-For": "203.0.113.55" },
  });
  assert.equal(nativeSpoofedXff.statusCode, 403);
  nativeSpoofedXff.socket.destroy();

  const nativeSpoofedHost = await connectRawWs({
    port: started.port,
    path: "/ws/native-browser/stream",
    headers: { Host: "remote.example.com" },
  });
  assert.equal(nativeSpoofedHost.statusCode, 403);
  nativeSpoofedHost.socket.destroy();

  // 2. Unmatched /ws/* path returns 404 (does not hang)
  const unknownWs = await connectRawWs({ port: started.port, path: "/ws/does-not-exist" });
  assert.equal(unknownWs.statusCode, 404);
  unknownWs.socket.destroy();

  // 3. POST /api/native-browser/soft-lock when Mac offline -> 503 NATIVE_STREAM_OFFLINE
  const offlineLockResp = await fetch(`${base}/api/native-browser/soft-lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ action: "enter", style: "black" }),
  });
  assert.equal(offlineLockResp.status, 503);
  const offlineLockJson = await offlineLockResp.json();
  assert.equal(offlineLockJson.ok, false);
  assert.equal(offlineLockJson.code, "NATIVE_STREAM_OFFLINE");

  // 4. Open SSE client to verify emitStatusNow() broadcast when Mac reports display_state
  const sseChunks = [];
  const sseReq = http.get(`${base}/api/events`, (sseRes) => {
    sseRes.on("data", (chunk) => sseChunks.push(chunk.toString("utf8")));
  });
  await waitForCondition(() => sseChunks.join("").includes("event: status"));

  // 5. Legitimate loopback native Mac connects & pushes display_state
  const native = await connectRawWs({ port: started.port, path: "/ws/native-browser/stream" });
  assert.equal(native.statusCode, 101);

  native.sendJson({
    type: "display_state",
    screenLocked: false,
    displayAsleep: false,
    softLockActive: true,
    softLockStyle: "wallpaper",
    accessibilityGranted: true,
    windowMinimized: false,
  });

  await waitForCondition(() => sseChunks.join("").includes('"softLockActive":true'));

  // Verify /api/status exposes nativeBrowserStreamConnected + nativeDisplayState
  const statusResp1 = await fetch(`${base}/api/status`);
  assert.equal(statusResp1.status, 200);
  const statusJson1 = await statusResp1.json();
  assert.equal(statusJson1.status.workbenchActivity.nativeBrowserStreamConnected, true);
  assert.equal(statusJson1.status.workbenchActivity.activeRemoteBrowserSession, null);
  assert.equal(statusJson1.status.workbenchActivity.nativeDisplayState.softLockActive, true);
  assert.equal(statusJson1.status.workbenchActivity.nativeDisplayState.softLockStyle, "wallpaper");
  assert.equal(statusJson1.status.workbenchActivity.nativeDisplayState.accessibilityGranted, true);

  // 6. POST /api/native-browser/soft-lock enforces remote auth & CSRF on tunnel and forwards to Mac
  const unauthSoftLock = await fetch(`${tunnelBase}/api/native-browser/soft-lock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "exit" }),
  });
  assert.equal(unauthSoftLock.status, 401);

  const csrfFailSoftLock = await fetch(`${tunnelBase}/api/native-browser/soft-lock`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `${SESSION_COOKIE_NAME}=${sessionA.token}`,
      Origin: "https://evil.example",
    },
    body: JSON.stringify({ action: "exit" }),
  });
  assert.equal(csrfFailSoftLock.status, 403);

  const okSoftLock = await fetch(`${tunnelBase}/api/native-browser/soft-lock`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `${SESSION_COOKIE_NAME}=${sessionA.token}`,
      Origin: tunnelBase,
    },
    body: JSON.stringify({ action: "enter", style: "wallpaper", autoLockMinutes: 20 }),
  });
  assert.equal(okSoftLock.status, 200);
  const okSoftLockJson = await okSoftLock.json();
  assert.equal(okSoftLockJson.ok, true);
  assert.equal(okSoftLockJson.action, "enter");
  assert.equal(okSoftLockJson.style, "wallpaper");
  await waitForCondition(() =>
    native.receivedMessages.some((m) => m.type === "soft_lock" && m.action === "enter" && m.autoLockMinutes === 20),
  );

  // 7. Remote viewer auth + CSRF + validateChat enforcement on /ws/chats/:chatId/browser-stream
  const unauthViewer = await connectRawWs({ port: started.tunnelPort, path: viewerWsPath });
  assert.equal(unauthViewer.statusCode, 401);
  unauthViewer.socket.destroy();

  const badOriginViewer = await connectRawWs({
    port: started.tunnelPort,
    path: viewerWsPath,
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${sessionA.token}`,
      Origin: "https://evil.example",
    },
  });
  assert.equal(badOriginViewer.statusCode, 403);
  badOriginViewer.socket.destroy();

  const missingChatViewer = await connectRawWs({
    port: started.tunnelPort,
    path: "/ws/chats/chat_nonexistent/browser-stream",
    headers: { Authorization: `Bearer ${sessionA.token}` },
  });
  assert.equal(missingChatViewer.statusCode, 404);
  missingChatViewer.socket.destroy();

  // Valid Cookie + Origin on tunnel connects cleanly
  const remoteViewerA = await connectRawWs({
    port: started.tunnelPort,
    path: viewerWsPath,
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${sessionA.token}`,
      Origin: tunnelBase,
    },
  });
  assert.equal(remoteViewerA.statusCode, 101);
  const dispA = await waitForCondition(() => remoteViewerA.receivedMessages.find((m) => m.type === "display_state"));

  // Unauthenticated connection attempt must NOT preempt active viewer A
  const probeViewer = await connectRawWs({ port: started.tunnelPort, path: viewerWsPath });
  assert.equal(probeViewer.statusCode, 401);
  probeViewer.socket.destroy();
  assert.equal(remoteViewerA.closed, false);

  // Verify /api/status exposes activeRemoteBrowserSession
  const statusResp2 = await fetch(`${base}/api/status`);
  const statusJson2 = await statusResp2.json();
  const activeSess = statusJson2.status.workbenchActivity.activeRemoteBrowserSession;
  assert.ok(activeSess);
  assert.equal(activeSess.chatId, chatId);
  assert.equal(activeSess.target, "foreground");
  assert.equal(activeSess.tabId, "tab_main");
  assert.ok(activeSess.startedAt > 0);
  assert.ok(activeSess.lastActivityAt >= activeSess.startedAt);

  // 8. Session revocation via DELETE /api/remote/sessions/:id immediately disconnects viewer A
  const revokeOneResp = await fetch(`${base}/api/remote/sessions/${encodeURIComponent(sessionA.session.id)}`, {
    method: "DELETE",
    headers: { "X-Requested-With": "fetch" },
  });
  assert.equal(revokeOneResp.status, 200);
  await waitForCondition(() =>
    remoteViewerA.receivedMessages.some((m) => m.type === "status" && m.state === "session_revoked"),
  );
  await waitForCondition(() => remoteViewerA.closeCode === BROWSER_STREAM_CLOSE_CODES.SESSION_REVOKED);
  await waitForCondition(() =>
    native.receivedMessages.some((m) => m.type === "stop" && m.streamId === dispA.streamId),
  );

  // 9. Session revocation via DELETE /api/remote/sessions (revoke all) disconnects viewer B
  const remoteViewerB = await connectRawWs({
    port: started.tunnelPort,
    path: viewerWsPath,
    headers: { Authorization: `Bearer ${sessionB.token}` },
  });
  assert.equal(remoteViewerB.statusCode, 101);
  const dispB = await waitForCondition(() => remoteViewerB.receivedMessages.find((m) => m.type === "display_state"));

  const revokeAllResp = await fetch(`${base}/api/remote/sessions`, {
    method: "DELETE",
    headers: { "X-Requested-With": "fetch" },
  });
  assert.equal(revokeAllResp.status, 200);
  await waitForCondition(() => remoteViewerB.closeCode === BROWSER_STREAM_CLOSE_CODES.SESSION_REVOKED);
  await waitForCondition(() =>
    native.receivedMessages.some((m) => m.type === "stop" && m.streamId === dispB.streamId),
  );

  sseReq.destroy();
  native.close(1000);
});

test("regression P0 #1a: WsConnection.close() and idle_timeout survive immediate peer TCP RST (resetAndDestroy) with zero uncaughtException", async () => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);

  const serverSockets = [];
  const wsServer = createBrowserStreamWsServer({
    pingIntervalMs: 0,
    idleTimeoutMs: 110,
    autoStartDelayMs: 0,
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req, socket, head) => {
    serverSockets.push(socket);
    wsServer.handleUpgrade(req, socket, head);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. Direct WsConnection.close() keeps error guard attached until socket closes, surviving ECONNRESET
    const directServerSock = await new Promise((resolve) => {
      const pairServer = net.createServer((s) => {
        pairServer.close();
        resolve(s);
      });
      pairServer.listen(0, "127.0.0.1", () => {
        const peer = net.connect({ host: "127.0.0.1", port: pairServer.address().port });
        peer.on("error", () => {});
        pairServer._peer = peer;
      });
      server._pairServer = pairServer;
    });
    const directConn = new WsConnection(directServerSock, { pingIntervalMs: 0 });
    directConn.attach();
    directConn.close(4002, "Idle timeout");
    assert.ok(
      directServerSock.listenerCount("error") >= 1,
      "half-closed socket must retain error guard after WsConnection.close()",
    );
    assert.doesNotThrow(() => {
      const rstErr = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      directServerSock.emit("error", rstErr);
    });
    server._pairServer?._peer?.resetAndDestroy?.();
    await waitForCondition(() => directServerSock.closed);
    assert.equal(
      directServerSock.listenerCount("error"),
      0,
      "error guard listener must clean up after socket close",
    );

    // 2. End-to-end idle_timeout (4002) followed immediately by real TCP RST (resetAndDestroy) from peer
    const native = await connectRawWs({ port, path: "/ws/native-browser/stream" });
    assert.equal(native.statusCode, 101);

    const viewer = await connectRawWs({ port, path: "/ws/chats/chat_rst_idle/browser-stream" });
    assert.equal(viewer.statusCode, 101);
    const viewerServerSocket = serverSockets[serverSockets.length - 1];

    await waitForCondition(
      () => viewer.receivedMessages.some((m) => m.type === "status" && m.state === "idle_timeout"),
      { timeoutMs: 2000 },
    );
    // Immediately send TCP RST as Swift URLSessionWebSocketTask / mobile OS does on teardown
    viewer.socket.resetAndDestroy();
    await waitForCondition(() => viewerServerSocket.closed);

    // Also exercise preemption (4001) + immediate peer TCP RST
    const v1 = await connectRawWs({ port, path: "/ws/chats/chat_rst_preempt/browser-stream" });
    const v1ServerSock = serverSockets[serverSockets.length - 1];
    await waitForCondition(() => v1.receivedMessages.some((m) => m.type === "display_state"));

    const v2 = await connectRawWs({ port, path: "/ws/chats/chat_rst_preempt/browser-stream" });
    await waitForCondition(() => v1.receivedMessages.some((m) => m.type === "status" && m.state === "preempted"));
    v1.socket.resetAndDestroy();
    await waitForCondition(() => v1ServerSock.closed);

    // Let any nextTick/I/O error events settle
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(uncaught, [], "must emit zero uncaughtException on peer TCP RST");

    v2.close(1000);
    native.close(1000);
  } finally {
    process.removeListener("uncaughtException", onUncaught);
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("regression P0 #1b: upgrade rejection (403/404) and immediate peer TCP RST produce zero uncaughtException", async (t) => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-admin-rst-rej-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      remoteAccess: {
        enabled: true,
        allowLoopbackWithoutAuth: true,
        passwordHash: hashPassword("rst-rej-pass-99"),
        tunnelPort: 0,
      },
    }),
    "utf8",
  );

  const admin = createAdminServer({
    rootDir: dataDir,
    port: 0,
    tunnelPort: 1,
    tunnelBindPort: 0,
    autoStartBridge: false,
    autoStartMrPolling: false,
    takeOverStandalone: false,
    notifyMacOs: false,
    disableAutomationAutoStart: true,
    browserStreamOptions: { pingIntervalMs: 0 },
  });

  t.after(async () => {
    process.removeListener("uncaughtException", onUncaught);
    await admin.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const started = await admin.start();

  // Direct unit check on writeHttpRejection socket error guard
  const directSock = await new Promise((resolve) => {
    const srv = net.createServer((s) => {
      srv.close();
      resolve(s);
    });
    srv.listen(0, "127.0.0.1", () => {
      const peer = net.connect({ host: "127.0.0.1", port: srv.address().port });
      peer.on("error", () => {});
      srv._peer = peer;
    });
    admin._rstPeerServer = srv;
  });
  writeHttpRejection(directSock, 403, "Forbidden", {}, "Forbidden");
  assert.ok(directSock.listenerCount("error") >= 1, "writeHttpRejection must install socket error guard");
  assert.doesNotThrow(() => {
    directSock.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  });
  admin._rstPeerServer?._peer?.resetAndDestroy?.();
  await waitForCondition(() => directSock.closed);

  // Real HTTP Upgrade rejections (403 on tunnel native endpoint, 404 on unknown WS route) + immediate TCP RST
  const rej403 = await connectRawWs({
    port: started.tunnelPort,
    path: "/ws/native-browser/stream",
  });
  assert.equal(rej403.statusCode, 403);
  rej403.socket.resetAndDestroy();

  const rej404 = await connectRawWs({
    port: started.port,
    path: "/ws/nonexistent-route",
  });
  assert.equal(rej404.statusCode, 404);
  rej404.socket.resetAndDestroy();

  // Also test peer resetting mid-upgrade right after writing upgrade request bytes
  await new Promise((resolve) => {
    const raw = net.connect({ host: "127.0.0.1", port: started.port }, () => {
      raw.write(
        [
          "GET /ws/native-browser/stream HTTP/1.1",
          `Host: evil.example`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}`,
          "",
          "",
        ].join("\r\n"),
      );
      setImmediate(() => {
        raw.resetAndDestroy();
        resolve();
      });
    });
    raw.on("error", () => {});
  });

  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(uncaught, [], "rejected upgrades with immediate TCP RST must produce zero uncaughtException");
});

test("regression P2 #8: deduplicates identical explicit start after autoStartTimer while forwarding changed params and post-reconnect start", async () => {
  const wsServer = createBrowserStreamWsServer({
    pingIntervalMs: 0,
    idleTimeoutMs: 60_000,
    autoStartDelayMs: 60,
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wsServer.attachServer(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const native1 = await connectRawWs({ port, path: "/ws/native-browser/stream" });
    assert.equal(native1.statusCode, 101);

    const viewer = await connectRawWs({
      port,
      path: "/ws/chats/chat_dedup/browser-stream?target=foreground&tabId=tab_dedup_1",
    });
    assert.equal(viewer.statusCode, 101);

    // 1. Wait for autoStartTimer (60ms) to dispatch the first default start
    await waitForCondition(() => native1.receivedMessages.filter((m) => m.type === "start").length === 1);
    const firstStart = native1.receivedMessages.find((m) => m.type === "start");
    assert.equal(firstStart.target, "foreground");
    assert.equal(firstStart.tabId, "tab_dedup_1");
    assert.equal(firstStart.maxWidth, 960);
    assert.equal(firstStart.quality, 0.65);
    assert.equal(firstStart.inputMode, "appkit");

    const beforeActivityAt = wsServer.getActiveSessionSummary().lastActivityAt;
    await new Promise((r) => setTimeout(r, 20));

    // 2. Viewer sends delayed explicit start with identical effective parameters -> deduplicated, activity refreshed
    viewer.sendJson({
      type: "start",
      target: "foreground",
      tabId: "tab_dedup_1",
      maxWidth: 960,
      quality: 0.65,
      inputMode: "appkit",
    });
    viewer.sendJson({ type: "ping" });
    await waitForCondition(() => viewer.receivedMessages.filter((m) => m.type === "pong").length === 1);

    assert.equal(
      native1.receivedMessages.filter((m) => m.type === "start").length,
      1,
      "identical explicit start after autoStartTimer must not dispatch duplicate start to Mac",
    );
    assert.ok(
      wsServer.getActiveSessionSummary().lastActivityAt > beforeActivityAt,
      "duplicate explicit start must still refresh lastActivityAt",
    );

    // 3. Explicit start with changed inputMode or maxWidth MUST still be forwarded
    viewer.sendJson({
      type: "start",
      target: "foreground",
      tabId: "tab_dedup_1",
      maxWidth: 960,
      quality: 0.65,
      inputMode: "cgevent",
    });
    await waitForCondition(() => native1.receivedMessages.filter((m) => m.type === "start").length === 2);
    assert.equal(native1.receivedMessages.filter((m) => m.type === "start")[1].inputMode, "cgevent");

    viewer.sendJson({
      type: "start",
      target: "foreground",
      tabId: "tab_dedup_1",
      maxWidth: 720,
      quality: 0.65,
      inputMode: "cgevent",
    });
    await waitForCondition(() => native1.receivedMessages.filter((m) => m.type === "start").length === 3);
    assert.equal(native1.receivedMessages.filter((m) => m.type === "start")[2].maxWidth, 720);

    // Repeating those exact new params is again deduplicated
    viewer.sendJson({
      type: "start",
      target: "foreground",
      tabId: "tab_dedup_1",
      maxWidth: 720,
      quality: 0.65,
      inputMode: "cgevent",
    });
    viewer.sendJson({ type: "ping" });
    await waitForCondition(() => viewer.receivedMessages.filter((m) => m.type === "pong").length === 2);
    assert.equal(native1.receivedMessages.filter((m) => m.type === "start").length, 3);

    // 4. After Mac disconnects & reconnects, same-params start MUST be forwarded to the new Mac session
    native1.close(1000);
    await waitForCondition(() => wsServer.isNativeConnected() === false);

    const native2 = await connectRawWs({ port, path: "/ws/native-browser/stream" });
    assert.equal(native2.statusCode, 101);
    viewer.sendJson({
      type: "start",
      target: "foreground",
      tabId: "tab_dedup_1",
      maxWidth: 720,
      quality: 0.65,
      inputMode: "cgevent",
    });
    await waitForCondition(() => native2.receivedMessages.filter((m) => m.type === "start").length === 1);

    viewer.close(1000);
    native2.close(1000);
  } finally {
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("human takeover cooldown passthrough, viewer reconnect keeps manualLockActive, and relock suppression scopes to human reasons", async () => {
  const viewerEvents = [];
  const wsServer = createBrowserStreamWsServer({
    pingIntervalMs: 0,
    idleTimeoutMs: 60_000,
    autoStartDelayMs: 0,
    onViewerChange: (ev) => viewerEvents.push(ev),
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wsServer.attachServer(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const native = await connectRawWs({ port, path: "/ws/native-browser/stream" });
    assert.equal(native.statusCode, 101);

    // 1. display_state and locked_use_state pass through cooldown fields and lastRelockReason
    const cooldownUntil = Date.now() + 55_000;
    native.sendJson({
      type: "display_state",
      screenLocked: true,
      lockedUseActive: false,
      lastRelockReason: "physical_mouse_moved",
      cooldownUntil,
      cooldownRemainingMs: 55_000,
      cooldownReason: "physical_mouse_moved",
      inHumanTakeoverCooldown: true,
    });
    await waitForCondition(() => wsServer.getLockedUseState()?.inHumanTakeoverCooldown === true);
    assert.deepEqual(
      {
        lastRelockReason: wsServer.getLockedUseState().lastRelockReason,
        cooldownUntil: wsServer.getLockedUseState().cooldownUntil,
        cooldownRemainingMs: wsServer.getLockedUseState().cooldownRemainingMs,
        cooldownReason: wsServer.getLockedUseState().cooldownReason,
        inHumanTakeoverCooldown: wsServer.getLockedUseState().inHumanTakeoverCooldown,
      },
      {
        lastRelockReason: "physical_mouse_moved",
        cooldownUntil,
        cooldownRemainingMs: 55_000,
        cooldownReason: "physical_mouse_moved",
        inHumanTakeoverCooldown: true,
      },
    );

    // Clearing cooldown via locked_use_state resets fields cleanly
    native.sendJson({
      type: "locked_use_state",
      screenLocked: false,
      lockedUseActive: true,
      state: "active",
      cooldownUntil: null,
      cooldownRemainingMs: 0,
      cooldownReason: null,
      inHumanTakeoverCooldown: false,
    });
    await waitForCondition(() => wsServer.getLockedUseState()?.inHumanTakeoverCooldown === false);
    assert.equal(wsServer.getLockedUseState().cooldownUntil, null);
    assert.equal(wsServer.getLockedUseState().cooldownRemainingMs, 0);
    assert.equal(wsServer.getLockedUseState().cooldownReason, "");

    // lockedUseActive flipping true->false without explicit state resets stale "active" -> "idle"
    native.sendJson({
      type: "display_state",
      screenLocked: false,
      lockedUseActive: false,
    });
    await waitForCondition(() => wsServer.getLockedUseState()?.state === "idle");

    // 2. soft_lock(lock_mac) notifies onViewerChange with reason=lock_mac and new viewer does NOT clear manualLockActive
    const viewer1 = await connectRawWs({ port, path: "/ws/chats/chat_lu_1/browser-stream" });
    assert.equal(viewer1.statusCode, 101);
    viewerEvents.length = 0;
    const softRes = wsServer.sendSoftLockCommand({ action: "lock_mac" });
    assert.equal(softRes.ok, true);
    assert.equal(wsServer.isAutoUnlockSuppressed(), true);
    assert.ok(
      viewerEvents.some((ev) => ev.active === false && ev.reason === "lock_mac" && ev.relockReason === "lock_mac"),
    );

    native.sendJson({ type: "display_state", screenLocked: true, lockedUseActive: false });
    await waitForCondition(() => wsServer.getNativeDisplayState()?.screenLocked === true);

    viewer1.close(1000);
    await waitForCondition(() => wsServer.getStats().hasActiveViewer === false);

    const viewer2 = await connectRawWs({ port, path: "/ws/chats/chat_lu_2/browser-stream" });
    assert.equal(viewer2.statusCode, 101);
    assert.equal(wsServer.isAutoUnlockSuppressed(), true, "new viewer connection must not clear manualLockActive");

    // Physical unlock on Mac clears manualLockActive
    native.sendJson({ type: "display_state", screenLocked: false, lockedUseActive: false });
    await waitForCondition(() => wsServer.isAutoUnlockSuppressed() === false);

    // 3. Non-human locked_use_relock reason must NOT set manualLockActive or emit lock_mac
    viewerEvents.length = 0;
    const sysRelockPromise = wsServer.sendLockedUseCommand({
      type: "locked_use_relock",
      requestId: "req_sys_relock",
      reason: "manual_test",
    });
    await waitForCondition(() => native.receivedMessages.some((m) => m.requestId === "req_sys_relock"));
    assert.equal(wsServer.isAutoUnlockSuppressed(), false);
    assert.equal(viewerEvents.some((ev) => ev.reason === "lock_mac"), false);
    native.sendJson({ type: "locked_use_result", requestId: "req_sys_relock", ok: true, screenLocked: true });
    await sysRelockPromise;

    // 4. Human locked_use_relock reason (and omitted reason -> remote_locked_use_relock) sets manualLockActive & emits relockReason
    const humanRelockPromise = wsServer.sendLockedUseCommand({
      type: "locked_use_relock",
      requestId: "req_human_relock",
      reason: "manual_relock",
    });
    await waitForCondition(() => native.receivedMessages.some((m) => m.requestId === "req_human_relock"));
    assert.equal(wsServer.isAutoUnlockSuppressed(), true);
    assert.ok(
      viewerEvents.some((ev) => ev.active === false && ev.reason === "lock_mac" && ev.relockReason === "manual_relock"),
    );
    native.sendJson({
      type: "locked_use_result",
      requestId: "req_human_relock",
      ok: true,
      code: "already_unlocked",
      screenLocked: false,
      lockedUseActive: false,
    });
    await humanRelockPromise;
    await waitForCondition(() => wsServer.isAutoUnlockSuppressed() === false);

    viewer2.close(1000);
    native.close(1000);
  } finally {
    wsServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});
