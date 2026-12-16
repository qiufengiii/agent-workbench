import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { TerminalManager } from "../src/terminal-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";
import { SESSION_COOKIE_NAME, hashPassword } from "../src/remote-auth.mjs";
import {
  WS_OPCODES,
  computeAcceptKey,
  createTerminalWsServer,
  encodeWsFrame,
} from "../src/terminal-ws.mjs";

function waitForCondition(predicate, { timeoutMs = 6000, intervalMs = 25 } = {}) {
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

/**
 * Minimal RFC 6455 test client built on raw net.Socket so tests can verify
 * exact handshake headers, fragmentation, large frames, ping/pong, and close codes.
 */
function connectRawWs({ port, path: reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const key = headers["Sec-WebSocket-Key"] ?? crypto.randomBytes(16).toString("base64");
    const socket = net.connect({ host: "127.0.0.1", port });
    const receivedFrames = [];
    const receivedMessages = [];
    let rawHeaderBuf = Buffer.alloc(0);
    let handshakeDone = false;
    let rxBuf = Buffer.alloc(0);
    let closed = false;
    let closeCode = null;

    const parseServerFrames = (chunk) => {
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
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
        } else if (opcode === WS_OPCODES.CLOSE) {
          closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        }
      }
      rxBuf = offset < rxBuf.length ? Buffer.from(rxBuf.subarray(offset)) : Buffer.alloc(0);
    };

    const client = {
      socket,
      key,
      statusCode: 0,
      responseHeaders: {},
      receivedFrames,
      receivedMessages,
      get closeCode() {
        return closeCode;
      },
      get closed() {
        return closed;
      },
      sendRaw(buf) {
        socket.write(buf);
      },
      sendFrame(opcode, payload = Buffer.alloc(0), { fin = true, masked = true } = {}) {
        const maskKey = masked ? crypto.randomBytes(4) : null;
        socket.write(encodeWsFrame(opcode, payload, { fin, maskKey }));
      },
      sendJson(obj) {
        this.sendFrame(WS_OPCODES.TEXT, Buffer.from(JSON.stringify(obj), "utf8"));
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

test("RFC 6455 computeAcceptKey matches specification test vector", () => {
  assert.equal(computeAcceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
});

test("terminal-ws: handshake, replay, ordered bidirectional stream, fragmentation, ping/pong, resize, exit, and reconnect cleanup", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-term-ws-"));
  const mgr = new TerminalManager({
    defaultShell: "/bin/sh",
    idleTimeoutMs: 60_000,
    idleCheckIntervalMs: 30_000,
  });

  const wsServer = createTerminalWsServer({
    terminalManager: mgr,
    pingIntervalMs: 0,
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end("Not Found");
  });
  wsServer.attachServer(server);

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. Create real PTY and produce initial output before WS attaches (to verify replay)
    const term = mgr.createTerminal({
      chatId: "chat_ws_1",
      cwd: tmpDir,
      cols: 80,
      rows: 24,
      title: "WS Shell",
    });

    mgr.writeInput("chat_ws_1", term.termId, "echo PRE_WS_REPLAY_TOKEN\n");
    await waitForCondition(() => mgr.getBuffer("chat_ws_1", term.termId).buffer.includes("PRE_WS_REPLAY_TOKEN"));

    // 2. Connect WS client and verify RFC 6455 handshake + replay snapshot
    const client1 = await connectRawWs({
      port,
      path: `/ws/chats/chat_ws_1/terminals/${encodeURIComponent(term.termId)}`,
    });
    assert.equal(client1.statusCode, 101);
    assert.equal(client1.responseHeaders["sec-websocket-accept"], computeAcceptKey(client1.key));
    assert.equal(wsServer.getConnectionCount(), 1);

    const replayMsg = await waitForCondition(() => client1.receivedMessages.find((m) => m.type === "replay"));
    assert.ok(replayMsg.data.includes("PRE_WS_REPLAY_TOKEN"), "replay must include prior ring buffer");

    // 3. Verify terminal environment variables (TERM / COLORTERM / TERM_PROGRAM)
    client1.sendJson({ type: "input", data: "printf '%s|%s|%s\\n' \"$TERM\" \"$COLORTERM\" \"$TERM_PROGRAM\"\n" });
    await waitForCondition(() =>
      client1.receivedMessages
        .filter((m) => m.type === "output")
        .map((m) => m.data)
        .join("")
        .includes("xterm-256color|truecolor|AgentWorkbench"),
    );

    // 4. Verify fragmented client message with interleaved Ping control frame
    const fragCmd = JSON.stringify({ type: "input", data: "echo FRAG_PING_ORDER_OK\n" });
    const partA = Buffer.from(fragCmd.slice(0, 12), "utf8");
    const partB = Buffer.from(fragCmd.slice(12), "utf8");
    client1.sendFrame(WS_OPCODES.TEXT, partA, { fin: false });
    client1.sendFrame(WS_OPCODES.PING, Buffer.from("hb-check", "utf8"), { fin: true });
    client1.sendFrame(WS_OPCODES.CONTINUATION, partB, { fin: true });

    const pongFrame = await waitForCondition(() =>
      client1.receivedFrames.find((f) => f.opcode === WS_OPCODES.PONG),
    );
    assert.equal(pongFrame.payload.toString("utf8"), "hb-check");

    await waitForCondition(() =>
      client1.receivedMessages
        .filter((m) => m.type === "output")
        .map((m) => m.data)
        .join("")
        .includes("FRAG_PING_ORDER_OK"),
    );

    // 5. Verify ordered rapid input streaming
    for (const ch of ["e", "c", "h", "o", " ", "A", "B", "C", "1", "2", "3", "\n"]) {
      client1.sendJson({ type: "input", data: ch });
    }
    await waitForCondition(() =>
      client1.receivedMessages
        .filter((m) => m.type === "output")
        .map((m) => m.data)
        .join("")
        .includes("ABC123"),
    );

    // 6. Verify resize over WS updates real PTY winsize
    client1.sendJson({ type: "resize", cols: 136, rows: 44 });
    client1.sendJson({ type: "input", data: "stty size\n" });
    await waitForCondition(() =>
      client1.receivedMessages
        .filter((m) => m.type === "output")
        .map((m) => m.data)
        .join("")
        .includes("44 136"),
    );

    // 7. Verify large >64KiB output frame encoding/decoding (64-bit extended payload length)
    client1.sendJson({
      type: "input",
      data: "python3 -c 'import sys; sys.stdout.write(\"L\"*70000 + \"\\nBIG_FRAME_DONE\\n\")'\n",
    });
    await waitForCondition(
      () =>
        client1.receivedMessages
          .filter((m) => m.type === "output")
          .map((m) => m.data)
          .join("")
          .includes("BIG_FRAME_DONE"),
      { timeoutMs: 8000 },
    );

    // 8. Closing client1 cleans up subscription without terminating running PTY
    client1.close(1000);
    await waitForCondition(() => wsServer.getConnectionCount() === 0);
    assert.equal(mgr.getBuffer("chat_ws_1", term.termId).status, "running");

    // 9. Reconnect client2 -> receives replay and then exit event on shell exit
    const client2 = await connectRawWs({
      port,
      path: `/ws/chats/chat_ws_1/terminals/${encodeURIComponent(term.termId)}`,
    });
    assert.equal(client2.statusCode, 101);
    assert.equal(wsServer.getConnectionCount(), 1);
    const replay2 = await waitForCondition(() => client2.receivedMessages.find((m) => m.type === "replay"));
    assert.ok(replay2.data.includes("BIG_FRAME_DONE"));

    client2.sendJson({ type: "input", data: "exit 0\n" });
    const exitMsg = await waitForCondition(() => client2.receivedMessages.find((m) => m.type === "exit"));
    assert.equal(exitMsg.exitCode, 0);

    client2.close(1000);
    await waitForCondition(() => wsServer.getConnectionCount() === 0);
  } finally {
    wsServer.closeAll();
    mgr.closeAll();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("terminal-ws: enforces auth, protocol validation, unmasked-frame rejection, and 404/426 errors", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-term-ws-auth-"));
  const mgr = new TerminalManager({ defaultShell: "/bin/sh" });

  const wsServer = createTerminalWsServer({
    terminalManager: mgr,
    pingIntervalMs: 0,
    authenticateUpgrade: (req) => {
      if (req.headers.authorization === "Bearer valid-secret") {
        return { ok: true };
      }
      if (req.headers.origin === "https://evil.example") {
        return { ok: false, statusCode: 403, error: "CSRF validation failed" };
      }
      return { ok: false, statusCode: 401, error: "Unauthorized" };
    },
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wsServer.attachServer(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const term = mgr.createTerminal({ chatId: "chat_auth", cwd: tmpDir });
    const wsPath = `/ws/chats/chat_auth/terminals/${encodeURIComponent(term.termId)}`;

    // Unauthorized -> 401
    const unauth = await connectRawWs({ port, path: wsPath });
    assert.equal(unauth.statusCode, 401);
    unauth.socket.destroy();

    // Forbidden Origin -> 403
    const badOrigin = await connectRawWs({
      port,
      path: wsPath,
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(badOrigin.statusCode, 403);
    badOrigin.socket.destroy();

    // Wrong WebSocket version -> 426
    const badVer = await connectRawWs({
      port,
      path: wsPath,
      headers: {
        Authorization: "Bearer valid-secret",
        "Sec-WebSocket-Version": "8",
      },
    });
    assert.equal(badVer.statusCode, 426);
    assert.equal(badVer.responseHeaders["sec-websocket-version"], "13");
    badVer.socket.destroy();

    // Missing terminal -> 404
    const missingTerm = await connectRawWs({
      port,
      path: "/ws/chats/chat_auth/terminals/term_does_not_exist",
      headers: { Authorization: "Bearer valid-secret" },
    });
    assert.equal(missingTerm.statusCode, 404);
    missingTerm.socket.destroy();

    // Unknown WS path -> 404
    const badRoute = await connectRawWs({
      port,
      path: "/ws/unknown",
      headers: { Authorization: "Bearer valid-secret" },
    });
    assert.equal(badRoute.statusCode, 404);
    badRoute.socket.destroy();

    // Authorized connection sending unmasked client frame -> protocol error 1002
    const okClient = await connectRawWs({
      port,
      path: wsPath,
      headers: { Authorization: "Bearer valid-secret" },
    });
    assert.equal(okClient.statusCode, 101);
    okClient.sendFrame(WS_OPCODES.TEXT, Buffer.from('{"type":"ping"}', "utf8"), { masked: false });
    await waitForCondition(() => okClient.closeCode === 1002);
    await waitForCondition(() => wsServer.getConnectionCount() === 0);
  } finally {
    wsServer.closeAll();
    mgr.closeAll();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WorkbenchTerminalTab xterm.js UI: native shortcuts, WS streaming + SSE dedupe, serialized HTTP fallback, and dynamic light/dark theme", async () => {
  const uiCode = fs.readFileSync(path.join(process.cwd(), "src/ui/terminal-tab.js"), "utf8");

  // Verify vendor assets & VERSIONED_UI_ASSETS contract
  for (const rel of [
    "src/ui/vendor/xterm/xterm.css",
    "src/ui/vendor/xterm/xterm.js",
    "src/ui/vendor/xterm/addon-fit.js",
    "src/ui/vendor/xterm/addon-web-links.js",
  ]) {
    assert.ok(fs.existsSync(path.join(process.cwd(), rel)), `missing vendored xterm asset: ${rel}`);
  }
  const serverSrc = fs.readFileSync(path.join(process.cwd(), "src/admin-server.mjs"), "utf8");
  for (const name of [
    "vendor/xterm/xterm.css",
    "vendor/xterm/xterm.js",
    "vendor/xterm/addon-fit.js",
    "vendor/xterm/addon-web-links.js",
    "terminal-tab.css",
    "terminal-tab.js",
  ]) {
    assert.ok(serverSrc.includes(`name: "${name}"`), `VERSIONED_UI_ASSETS must register ${name}`);
  }

  // Mock minimal DOM + xterm.js + FitAddon + WebLinksAddon + WebSocket + MutationObserver
  function makeMockEl(tag = "div") {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      innerHTML: "",
      textContent: "",
      className: "",
      disabled: false,
      clientWidth: 640,
      clientHeight: 360,
      isConnected: true,
      children,
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) classes.add(c);
          else classes.delete(c);
        },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) || null; },
      appendChild(child) { children.push(child); return child; },
      remove() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      querySelectorAll() { return []; },
      focus() {},
      getBoundingClientRect() {
        return { width: el.clientWidth, height: el.clientHeight };
      },
    };
    return el;
  }

  const domBySel = {
    "[data-kt-root]": makeMockEl("div"),
    "[data-kt-tabs]": makeMockEl("div"),
    "[data-kt-banner]": makeMockEl("div"),
    "[data-kt-viewport]": makeMockEl("div"),
    "[data-kt-new]": makeMockEl("button"),
    "[data-kt-clear]": makeMockEl("button"),
    "[data-kt-quote]": makeMockEl("button"),
  };

  let renderedMarkup = "";
  const hostEl = {
    get innerHTML() { return renderedMarkup; },
    set innerHTML(v) { renderedMarkup = String(v); },
    isConnected: true,
    querySelector(sel) {
      return domBySel[sel] || null;
    },
  };

  const docClasses = new Set(["dark"]);
  let themeObserverCb = null;
  class MockMutationObserver {
    constructor(cb) {
      themeObserverCb = cb;
    }
    observe() {}
    disconnect() {
      themeObserverCb = null;
    }
  }

  const createdTerms = [];
  class MockTerminal {
    constructor(options) {
      this.options = { ...options };
      this.cols = 80;
      this.rows = 24;
      this.written = [];
      this.cleared = 0;
      this.resetCount = 0;
      this.selectedText = "";
      this.selectionCleared = 0;
      this.selectAllCalled = 0;
      this.focused = 0;
      this.keyHandler = null;
      this.dataHandlers = [];
      this.addons = [];
      this.disposed = false;
      this.buffer = {
        active: {
          length: 2,
          getLine(i) {
            return {
              isWrapped: false,
              translateToString() {
                return i === 0 ? "line-one" : "line-two";
              },
            };
          },
        },
      };
      createdTerms.push(this);
    }
    loadAddon(addon) { this.addons.push(addon); }
    open(el) { this.element = el; }
    attachCustomKeyEventHandler(fn) { this.keyHandler = fn; }
    onData(fn) {
      this.dataHandlers.push(fn);
      return { dispose() {} };
    }
    write(d) { this.written.push(d); }
    clear() { this.cleared += 1; }
    reset() { this.resetCount += 1; this.written = []; }
    hasSelection() { return Boolean(this.selectedText); }
    getSelection() { return this.selectedText; }
    clearSelection() { this.selectedText = ""; this.selectionCleared += 1; }
    selectAll() { this.selectAllCalled += 1; }
    focus() { this.focused += 1; }
    dispose() { this.disposed = true; }
  }

  let proposedDims = { cols: 112, rows: 34 };
  class MockFitAddon {
    proposeDimensions() { return proposedDims; }
    fit() {
      const t = createdTerms[createdTerms.length - 1];
      if (t && proposedDims) {
        t.cols = proposedDims.cols;
        t.rows = proposedDims.rows;
      }
    }
  }

  class MockWebLinksAddon {
    constructor(handler) {
      this.handler = handler;
    }
  }

  const createdSockets = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      createdSockets.push(this);
    }
    send(payload) {
      this.sent.push(JSON.parse(payload));
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const copiedTexts = [];
  const httpInputs = [];
  let releaseFirstPost = null;
  let postCallCount = 0;

  const mockApi = async (url, init) => {
    if (url.endsWith("/terminals")) {
      return {
        ok: true,
        terminals: [{ termId: "term_x1", id: "term_x1", status: "running", cwd: "/tmp", title: "终端 1" }],
      };
    }
    if (url.includes("/buffer")) {
      return { ok: true, buffer: "fallback-buf", seq: 1, status: "running" };
    }
    if (url.includes("/input")) {
      postCallCount += 1;
      const body = JSON.parse(init.body);
      if (postCallCount === 1) {
        await new Promise((resolve) => {
          releaseFirstPost = resolve;
        });
      }
      httpInputs.push(body.data);
      return { ok: true };
    }
    return { ok: true };
  };

  const sandbox = {
    window: {},
    document: {
      hidden: false,
      documentElement: {
        classList: {
          contains: (c) => docClasses.has(c),
        },
      },
      createElement: (tag) => makeMockEl(tag),
      addEventListener() {},
      removeEventListener() {},
    },
    navigator: {
      clipboard: {
        writeText: async (txt) => { copiedTexts.push(txt); },
      },
    },
    location: { protocol: "http:", host: "127.0.0.1:18766" },
    isSecureContext: true,
    Terminal: MockTerminal,
    FitAddon: { FitAddon: MockFitAddon },
    WebLinksAddon: { WebLinksAddon: MockWebLinksAddon },
    WebSocket: MockWebSocket,
    MutationObserver: MockMutationObserver,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Date,
    RegExp,
    Promise,
    Error,
    JSON,
    encodeURIComponent,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(uiCode, sandbox);

  const tabApi = sandbox.window.WorkbenchTerminalTab;
  const quotedBlocks = [];
  tabApi.mount(hostEl, {
    chatId: "chat_ui_1",
    cwd: "/tmp",
    api: mockApi,
    onQuoteToChat: (block) => quotedBlocks.push(block),
  });

  await waitForCondition(() => createdTerms.length === 1 && createdSockets.length === 1);

  // Verify fake input bar & redundant statusbar are completely removed
  assert.ok(!renderedMarkup.includes("kt-input-bar"), "fake bottom input bar must be removed");
  assert.ok(!renderedMarkup.includes("kt-statusbar"), "redundant bottom statusbar must be removed");
  assert.ok(!renderedMarkup.includes("data-kt-ctrlc"), "redundant Ctrl+C text button must be removed");
  assert.ok(!renderedMarkup.includes("kt-btn primary"), "high-contrast black text button must be removed");

  const term = createdTerms[0];
  const ws = createdSockets[0];
  assert.equal(ws.url, "ws://127.0.0.1:18766/ws/chats/chat_ui_1/terminals/term_x1");
  assert.equal(term.options.theme.background, "#0d0d10", "dark theme background should be #0d0d10");

  // Serialized HTTP fallback ordering while WS is not open yet
  term.dataHandlers[0]("a");
  term.dataHandlers[0]("b");
  term.dataHandlers[0]("c");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(httpInputs.length, 0, "second batch must wait for first POST to finish");
  releaseFirstPost();
  await waitForCondition(() => httpInputs.join("") === "abc");
  assert.equal(httpInputs.join(""), "abc", "serialized HTTP fallback must preserve exact keystroke order");

  // Open WS, send replay + live output, verify SSE dedupe while WS connected
  ws.readyState = 1;
  ws.onopen();
  ws.onmessage({ data: JSON.stringify({ type: "replay", data: "welcome\r\n", seq: 2, status: "running" }) });
  assert.ok(term.written.includes("welcome\r\n"));

  ws.onmessage({ data: JSON.stringify({ type: "output", data: "live-1", seq: 3 }) });
  tabApi.handleEvent({ type: "terminal_output", payload: { chatId: "chat_ui_1", termId: "term_x1", data: "live-1", seq: 3 } });
  assert.equal(term.written.filter((x) => x === "live-1").length, 1, "SSE must not duplicate WS live output");

  // Verify macOS native shortcuts via attachCustomKeyEventHandler
  const fireKey = (props) => {
    let prevented = false;
    let stopped = false;
    const ret = term.keyHandler({
      type: "keydown",
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      ...props,
    });
    return { ret, prevented, stopped };
  };

  ws.sent.length = 0;
  // Cmd+C with selection -> copies & stops
  term.selectedText = "selected-output";
  const cmdC = fireKey({ metaKey: true, key: "c" });
  assert.equal(cmdC.ret, false);
  assert.equal(cmdC.prevented, true);
  assert.deepEqual(copiedTexts, ["selected-output"]);

  // Cmd+C without selection -> passthrough (not prevented)
  term.selectedText = "";
  const cmdCNoSel = fireKey({ metaKey: true, key: "c" });
  assert.equal(cmdCNoSel.ret, false);
  assert.equal(cmdCNoSel.prevented, false);

  // Cmd+V -> native paste passthrough (not prevented)
  const cmdV = fireKey({ metaKey: true, key: "v" });
  assert.equal(cmdV.ret, false);
  assert.equal(cmdV.prevented, false);

  // Ctrl+C -> sends \x03
  fireKey({ ctrlKey: true, key: "c" });
  // Cmd+K -> clears terminal + sends \x0c
  fireKey({ metaKey: true, key: "k" });
  // Cmd+Backspace -> \x15, Option+Backspace -> \x17
  fireKey({ metaKey: true, key: "Backspace" });
  fireKey({ altKey: true, key: "Backspace" });
  // Option+Left/Right -> \x1bb / \x1bf, Cmd+Left/Right -> \x01 / \x05
  fireKey({ altKey: true, key: "ArrowLeft" });
  fireKey({ altKey: true, key: "ArrowRight" });
  fireKey({ metaKey: true, key: "ArrowLeft" });
  fireKey({ metaKey: true, key: "ArrowRight" });

  assert.equal(term.cleared, 1);
  assert.deepEqual(
    ws.sent.filter((m) => m.type === "input").map((m) => m.data),
    ["\x03", "\x0c", "\x15", "\x17", "\x1bb", "\x1bf", "\x01", "\x05"],
  );

  // Hidden viewport (0x0) must never shrink PTY
  term.element.clientWidth = 0;
  term.element.clientHeight = 0;
  const resizeCountBefore = ws.sent.filter((m) => m.type === "resize").length;
  assert.equal(tabApi.fit(hostEl, { forceResize: true }), false);
  assert.equal(ws.sent.filter((m) => m.type === "resize").length, resizeCountBefore);

  // Visible viewport resizes accurately
  term.element.clientWidth = 720;
  term.element.clientHeight = 400;
  proposedDims = { cols: 120, rows: 36 };
  assert.equal(tabApi.fit(hostEl), true);
  const lastResize = ws.sent.filter((m) => m.type === "resize").pop();
  assert.deepEqual(lastResize, { type: "resize", cols: 120, rows: 36 });

  // Dynamic Light/Dark theme switch via MutationObserver
  docClasses.delete("dark");
  themeObserverCb();
  assert.equal(term.options.theme.background, "#fafafa", "light mode must switch to #fafafa paper background");
  assert.equal(term.options.theme.foreground, "#18181b");

  docClasses.add("dark");
  themeObserverCb();
  assert.equal(term.options.theme.background, "#0d0d10", "dark mode must restore #0d0d10 background");

  // Unmount cleans up WS, xterm, and observers
  tabApi.unmount(hostEl);
  assert.equal(term.disposed, true);
  assert.equal(ws.readyState, 3);
  assert.equal(themeObserverCb, null);
});

test("admin-server integration: serves vendor xterm assets and enforces auth on /ws/chats/:chatId/terminals/:termId", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-admin-term-ws-"));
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
        passwordHash: hashPassword("ws-test-pass-99"),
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
    terminalOptions: { defaultShell: "/bin/sh" },
  });

  t.after(async () => {
    await admin.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const started = await admin.start();
  const base = `http://127.0.0.1:${started.port}`;

  // 1. All 4 vendored xterm static assets are served with correct MIME types
  for (const [assetPath, mimePrefix] of [
    ["/vendor/xterm/xterm.css", "text/css"],
    ["/vendor/xterm/xterm.js", "application/javascript"],
    ["/vendor/xterm/addon-fit.js", "application/javascript"],
    ["/vendor/xterm/addon-web-links.js", "application/javascript"],
  ]) {
    const resp = await fetch(`${base}${assetPath}`);
    assert.equal(resp.status, 200, `expected 200 for ${assetPath}`);
    assert.ok(String(resp.headers.get("content-type") || "").startsWith(mimePrefix));
  }

  // 2. Create chat and terminal via HTTP API
  const chatResp = await fetch(`${base}/api/chats`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ title: "WS Integration Chat", defaultCwd: workDir }),
  });
  assert.equal(chatResp.status, 201);
  const chatJson = await chatResp.json();
  const chatId = chatJson.chat?.id || chatJson.id;
  assert.ok(chatId);

  const termResp = await fetch(`${base}/api/chats/${encodeURIComponent(chatId)}/terminals`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" },
    body: JSON.stringify({ cwd: workDir, cols: 90, rows: 25 }),
  });
  assert.equal(termResp.status, 201);
  const { terminal } = await termResp.json();
  const wsPath = `/ws/chats/${encodeURIComponent(chatId)}/terminals/${encodeURIComponent(terminal.termId)}`;

  // 3. Loopback WS connects cleanly, runs command, and resizes PTY
  const wsClient = await connectRawWs({ port: started.port, path: wsPath });
  assert.equal(wsClient.statusCode, 101);
  await waitForCondition(() => wsClient.receivedMessages.some((m) => m.type === "replay"));
  wsClient.sendJson({ type: "input", data: "echo ADMIN_WS_READY\n" });
  await waitForCondition(() =>
    wsClient.receivedMessages
      .filter((m) => m.type === "output")
      .map((m) => m.data)
      .join("")
      .includes("ADMIN_WS_READY"),
  );
  wsClient.sendJson({ type: "resize", cols: 128, rows: 38 });
  wsClient.sendJson({ type: "input", data: "stty size; echo ADMIN_WS_OK\n" });
  await waitForCondition(() => {
    const out = wsClient.receivedMessages
      .filter((m) => m.type === "output")
      .map((m) => m.data)
      .join("");
    return out.includes("38 128") && out.includes("ADMIN_WS_OK");
  });
  wsClient.close(1000);

  // 4. Force-auth tunnel listener rejects unauthenticated WS upgrade with 401 and bad Origin with 403
  assert.ok(started.tunnelPort > 0, "force-auth tunnel listener should be active");
  const unauthTunnel = await connectRawWs({ port: started.tunnelPort, path: wsPath });
  assert.equal(unauthTunnel.statusCode, 401);
  unauthTunnel.socket.destroy();

  const createdSession = admin.remoteAuth.createSession({ ip: "127.0.0.1", userAgent: "ws-test" });
  const badOriginTunnel = await connectRawWs({
    port: started.tunnelPort,
    path: wsPath,
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${createdSession.token}`,
      Origin: "https://evil.attacker.example",
    },
  });
  assert.equal(badOriginTunnel.statusCode, 403);
  badOriginTunnel.socket.destroy();

  const okCookieTunnel = await connectRawWs({
    port: started.tunnelPort,
    path: wsPath,
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${createdSession.token}`,
      Origin: `http://127.0.0.1:${started.tunnelPort}`,
    },
  });
  assert.equal(okCookieTunnel.statusCode, 101);
  await waitForCondition(() => okCookieTunnel.receivedMessages.some((m) => m.type === "replay"));
  okCookieTunnel.close(1000);

  const okBearerTunnel = await connectRawWs({
    port: started.tunnelPort,
    path: wsPath,
    headers: {
      Authorization: `Bearer ${createdSession.token}`,
    },
  });
  assert.equal(okBearerTunnel.statusCode, 101);
  await waitForCondition(() => okBearerTunnel.receivedMessages.some((m) => m.type === "replay"));
  okBearerTunnel.close(1000);
});
