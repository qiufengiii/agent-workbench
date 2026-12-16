/**
 * Zero-dependency RFC 6455 WebSocket server for interactive PTY terminal streaming.
 *
 * Route: /ws/chats/:chatId/terminals/:termId
 *
 * Server -> Client JSON frames:
 *   { type: "replay", data: string, seq: number, cols: number, rows: number, status: string }
 *   { type: "output", data: string, seq: number }
 *   { type: "exit", exitCode: number | null, signal: string | null }
 *   { type: "pong", ts: number }
 *   { type: "error", error: string }
 *
 * Client -> Server JSON frames:
 *   { type: "input", data: string }
 *   { type: "resize", cols: number, rows: number }
 *   { type: "ping" }
 */
import crypto from "node:crypto";

export const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const WS_OPCODES = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

export const DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB per frame
export const DEFAULT_MAX_MESSAGE_BYTES = 2 * 1024 * 1024; // 2 MiB reassembled message
export const DEFAULT_MAX_SOCKET_BACKLOG_BYTES = 16 * 1024 * 1024; // 16 MiB write queue ceiling
export const DEFAULT_PING_INTERVAL_MS = 25_000;

const TERMINAL_WS_ROUTE_RE = /^\/ws\/chats\/([^/]+)\/terminals\/([^/]+)$/;

export function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash("sha1")
    .update(`${String(secWebSocketKey || "").trim()}${WS_GUID}`)
    .digest("base64");
}

/**
 * Encode an unmasked (server -> client) or optionally masked (for testing) RFC 6455 frame.
 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0), { fin = true, maskKey = null } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ""), "utf8");
  const len = data.length;
  const masked = Boolean(maskKey);

  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  if (masked) headerLen += 4;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    frame[1] = (masked ? 0x80 : 0x00) | len;
  } else if (len <= 0xffff) {
    frame[1] = (masked ? 0x80 : 0x00) | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = (masked ? 0x80 : 0x00) | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const keyBuf = Buffer.isBuffer(maskKey) && maskKey.length === 4 ? maskKey : crypto.randomBytes(4);
    keyBuf.copy(frame, offset, 0, 4);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = data[i] ^ keyBuf[i & 3];
    }
  } else if (len > 0) {
    data.copy(frame, offset);
  }

  return frame;
}

function encodeClosePayload(code = 1000, reason = "") {
  const reasonBuf = reason ? Buffer.from(String(reason), "utf8").subarray(0, 123) : Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length);
  buf.writeUInt16BE(code & 0xffff, 0);
  if (reasonBuf.length > 0) {
    reasonBuf.copy(buf, 2);
  }
  return buf;
}

function hasConnectionUpgradeToken(headerValue) {
  const raw = String(headerValue || "");
  if (!raw) return false;
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .includes("upgrade");
}

function isValidWebSocketKey(key) {
  const raw = String(key || "").trim();
  if (!raw || raw.length > 64) return false;
  if (!/^[A-Za-z0-9+/]+=*$/.test(raw)) return false;
  try {
    return Buffer.from(raw, "base64").length === 16;
  } catch {
    return false;
  }
}

function writeHttpRejection(socket, statusCode, statusText, extraHeaders = {}, body = "") {
  if (!socket || socket.destroyed) return;
  const bodyBuf = Buffer.from(String(body || statusText || ""), "utf8");
  const lines = [
    `HTTP/1.1 ${statusCode} ${statusText}`,
    "Connection: close",
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${bodyBuf.length}`,
  ];
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v !== undefined && v !== null) {
      lines.push(`${k}: ${v}`);
    }
  }
  lines.push("", "");
  try {
    socket.write(Buffer.concat([Buffer.from(lines.join("\r\n"), "ascii"), bodyBuf]));
  } catch {
    // Ignore write failure on already-closing socket
  }
  try {
    socket.end();
  } catch {
    // Ignore
  }
  try {
    socket.destroySoon?.();
  } catch {
    // Ignore
  }
}

export function matchTerminalWsPath(pathname) {
  const match = String(pathname || "").match(TERMINAL_WS_ROUTE_RE);
  if (!match) return null;
  try {
    return {
      chatId: decodeURIComponent(match[1]),
      termId: decodeURIComponent(match[2]),
    };
  } catch {
    return { invalidEncoding: true };
  }
}

class TerminalWsConnection {
  constructor(socket, { chatId, termId, terminalManager, maxPayloadBytes, maxMessageBytes, maxBacklogBytes, pingIntervalMs, onClose, logger }) {
    this.socket = socket;
    this.chatId = chatId;
    this.termId = termId;
    this.terminalManager = terminalManager;
    this.maxPayloadBytes = maxPayloadBytes;
    this.maxMessageBytes = maxMessageBytes;
    this.maxBacklogBytes = maxBacklogBytes;
    this.pingIntervalMs = pingIntervalMs;
    this.onClose = onClose;
    this.logger = logger;

    this.closed = false;
    this.closeFrameSent = false;
    this.isAlive = true;
    this.unsubscribe = null;
    this.pingTimer = null;

    // Frame parser state
    this._rxBuf = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;

    this._onData = (chunk) => this._handleData(chunk);
    this._onSocketClose = () => this._cleanup();
    this._onSocketError = () => this._cleanup();
    this._onSocketEnd = () => {
      if (!this.closed) {
        this.close(1000);
      }
    };
  }

  start({ snapshot, unsubscribe, head }) {
    this.unsubscribe = unsubscribe;

    try {
      this.socket.setNoDelay(true);
      this.socket.setKeepAlive(true, 30_000);
    } catch {
      // Ignore socket tuning failures
    }

    this.socket.on("data", this._onData);
    this.socket.on("close", this._onSocketClose);
    this.socket.on("error", this._onSocketError);
    this.socket.on("end", this._onSocketEnd);

    // Send initial ring-buffer replay snapshot
    this.sendJson({
      type: "replay",
      data: typeof snapshot?.buffer === "string" ? snapshot.buffer : "",
      seq: Number(snapshot?.seq || 0),
      cols: snapshot?.cols,
      rows: snapshot?.rows,
      status: snapshot?.status || "running",
    });

    if (snapshot?.status === "exited") {
      this.sendJson({
        type: "exit",
        exitCode: snapshot.exitCode ?? null,
        signal: snapshot.signal ?? null,
      });
    }

    if (this.pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => {
        if (this.closed) return;
        if (!this.isAlive) {
          this.terminate();
          return;
        }
        this.isAlive = false;
        this.sendPing();
      }, this.pingIntervalMs);
      this.pingTimer.unref?.();
    }

    if (head && head.length > 0) {
      this._handleData(head);
    }
  }

  handleTerminalEvent(ev) {
    if (this.closed || !ev || typeof ev !== "object") return;
    if (ev.chatId !== this.chatId || ev.termId !== this.termId) return;
    if (ev.type === "terminal_output") {
      this.sendJson({
        type: "output",
        data: String(ev.data || ""),
        seq: Number(ev.seq || 0),
      });
    } else if (ev.type === "terminal_exit") {
      this.sendJson({
        type: "exit",
        exitCode: ev.exitCode ?? null,
        signal: ev.signal ?? null,
      });
    }
  }

  _writeFrame(frame) {
    if (this.closed || !this.socket || this.socket.destroyed || !this.socket.writable) {
      return false;
    }
    if (this.maxBacklogBytes > 0 && this.socket.writableLength > this.maxBacklogBytes) {
      this.logger?.warn?.(
        `[terminal-ws] closing slow client (${this.chatId}/${this.termId}, backlog=${this.socket.writableLength})`,
      );
      this.terminate();
      return false;
    }
    try {
      this.socket.write(frame);
      return true;
    } catch {
      this._cleanup();
      return false;
    }
  }

  sendJson(obj) {
    const payload = Buffer.from(JSON.stringify(obj), "utf8");
    return this._writeFrame(encodeWsFrame(WS_OPCODES.TEXT, payload));
  }

  sendPing(payload = Buffer.alloc(0)) {
    return this._writeFrame(encodeWsFrame(WS_OPCODES.PING, payload));
  }

  sendPong(payload = Buffer.alloc(0)) {
    return this._writeFrame(encodeWsFrame(WS_OPCODES.PONG, payload));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    if (!this.closeFrameSent && this.socket && !this.socket.destroyed && this.socket.writable) {
      this.closeFrameSent = true;
      try {
        this.socket.write(encodeWsFrame(WS_OPCODES.CLOSE, encodeClosePayload(code, reason)));
      } catch {
        // Ignore
      }
      try {
        this.socket.end();
      } catch {
        // Ignore
      }
    }
    this._cleanup();
  }

  terminate() {
    if (this.closed) return;
    this._cleanup();
    try {
      this.socket?.destroy();
    } catch {
      // Ignore
    }
  }

  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.unsubscribe) {
      try {
        this.unsubscribe();
      } catch {
        // Ignore
      }
      this.unsubscribe = null;
    }
    if (this.socket) {
      this.socket.removeListener("data", this._onData);
      this.socket.removeListener("close", this._onSocketClose);
      this.socket.removeListener("error", this._onSocketError);
      this.socket.removeListener("end", this._onSocketEnd);
    }
    this._rxBuf = Buffer.alloc(0);
    this._fragChunks = [];
    this._fragBytes = 0;
    this._fragOpcode = null;
    this.onClose?.(this);
  }

  _handleData(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return;
    this.isAlive = true;

    const buf = this._rxBuf.length > 0 ? Buffer.concat([this._rxBuf, chunk]) : chunk;
    let offset = 0;

    while (!this.closed && buf.length - offset >= 2) {
      const b0 = buf[offset];
      const b1 = buf[offset + 1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;

      if (rsv !== 0) {
        this.close(1002, "Unsupported RSV bits");
        return;
      }
      if (!masked) {
        // RFC 6455 Section 5.1: client-to-server frames MUST be masked
        this.close(1002, "Client frame must be masked");
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (opcode !== WS_OPCODES.CLOSE && opcode !== WS_OPCODES.PING && opcode !== WS_OPCODES.PONG) {
          this.close(1002, "Unsupported control opcode");
          return;
        }
        if (!fin || payloadLen > 125) {
          this.close(1002, "Invalid control frame");
          return;
        }
      } else if (
        opcode !== WS_OPCODES.CONTINUATION &&
        opcode !== WS_OPCODES.TEXT &&
        opcode !== WS_OPCODES.BINARY
      ) {
        this.close(1002, "Unsupported data opcode");
        return;
      }

      let cursor = offset + 2;
      if (payloadLen === 126) {
        if (buf.length - cursor < 2) break;
        payloadLen = buf.readUInt16BE(cursor);
        cursor += 2;
      } else if (payloadLen === 127) {
        if (buf.length - cursor < 8) break;
        if ((buf[cursor] & 0x80) !== 0) {
          this.close(1002, "Invalid 64-bit length");
          return;
        }
        const bigLen = buf.readBigUInt64BE(cursor);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, "Frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        cursor += 8;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, "Frame too large");
        return;
      }

      const frameEnd = cursor + 4 + payloadLen;
      if (buf.length < frameEnd) {
        break;
      }

      const mask0 = buf[cursor];
      const mask1 = buf[cursor + 1];
      const mask2 = buf[cursor + 2];
      const mask3 = buf[cursor + 3];
      const payloadStart = cursor + 4;

      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        const m = (i & 3) === 0 ? mask0 : (i & 3) === 1 ? mask1 : (i & 3) === 2 ? mask2 : mask3;
        payload[i] = buf[payloadStart + i] ^ m;
      }

      offset = frameEnd;
      this._handleFrame(opcode, fin, payload);
    }

    if (!this.closed) {
      this._rxBuf = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
    }
  }

  _handleFrame(opcode, fin, payload) {
    if (opcode === WS_OPCODES.PING) {
      this.sendPong(payload);
      return;
    }
    if (opcode === WS_OPCODES.PONG) {
      this.isAlive = true;
      return;
    }
    if (opcode === WS_OPCODES.CLOSE) {
      if (payload.length === 1) {
        this.close(1002, "Invalid close frame");
        return;
      }
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const validCode =
        code === 1000 ||
        code === 1001 ||
        code === 1002 ||
        code === 1003 ||
        (code >= 1007 && code <= 1011) ||
        (code >= 3000 && code <= 4999);
      this.close(validCode ? code : 1002);
      return;
    }

    // Data frames (support fragmentation per RFC 6455 Section 5.4)
    if (opcode === WS_OPCODES.TEXT || opcode === WS_OPCODES.BINARY) {
      if (this._fragOpcode !== null) {
        this.close(1002, "Unexpected new data frame during fragmentation");
        return;
      }
      if (fin) {
        this._handleMessage(opcode, payload);
        return;
      }
      if (payload.length > this.maxMessageBytes) {
        this.close(1009, "Message too large");
        return;
      }
      this._fragOpcode = opcode;
      this._fragChunks = [payload];
      this._fragBytes = payload.length;
      return;
    }

    if (opcode === WS_OPCODES.CONTINUATION) {
      if (this._fragOpcode === null) {
        this.close(1002, "Unexpected continuation frame");
        return;
      }
      if (this._fragBytes + payload.length > this.maxMessageBytes) {
        this.close(1009, "Message too large");
        return;
      }
      this._fragChunks.push(payload);
      this._fragBytes += payload.length;
      if (fin) {
        const fullOpcode = this._fragOpcode;
        const fullPayload = Buffer.concat(this._fragChunks, this._fragBytes);
        this._fragOpcode = null;
        this._fragChunks = [];
        this._fragBytes = 0;
        this._handleMessage(fullOpcode, fullPayload);
      }
    }
  }

  _handleMessage(opcode, payload) {
    if (opcode !== WS_OPCODES.TEXT) {
      return;
    }
    let msg;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch {
      this.sendJson({ type: "error", error: "Invalid JSON payload" });
      return;
    }
    if (!msg || typeof msg !== "object") return;

    const type = String(msg.type || "");
    if (type === "input") {
      const data = msg.data !== undefined ? msg.data : msg.input;
      if (typeof data !== "string" || data.length === 0) return;
      try {
        this.terminalManager.writeInput(this.chatId, this.termId, data);
      } catch (err) {
        this.sendJson({ type: "error", error: err?.message || "Terminal input failed" });
      }
    } else if (type === "resize") {
      const cols = Number(msg.cols);
      const rows = Number(msg.rows);
      if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
      try {
        this.terminalManager.resize(this.chatId, this.termId, cols, rows);
      } catch (err) {
        this.sendJson({ type: "error", error: err?.message || "Terminal resize failed" });
      }
    } else if (type === "ping") {
      this.sendJson({ type: "pong", ts: Date.now() });
    }
  }
}

/**
 * Create a lightweight zero-dependency WebSocket server bound to a TerminalManager.
 */
export function createTerminalWsServer({
  terminalManager,
  authenticateUpgrade = null,
  validateChat = null,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
  maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
  maxBacklogBytes = DEFAULT_MAX_SOCKET_BACKLOG_BYTES,
  pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  logger = null,
} = {}) {
  if (!terminalManager) {
    throw new Error("createTerminalWsServer requires terminalManager");
  }

  const connections = new Set();

  const handleUpgrade = async (req, socket, head, reqOpts = {}) => {
    const rawUrl = req?.url || "/";
    let urlObj;
    try {
      const hostHeader = req?.headers?.host || "127.0.0.1";
      urlObj = new URL(rawUrl, `http://${hostHeader}`);
    } catch {
      writeHttpRejection(socket, 400, "Bad Request", {}, "Malformed request URL");
      return true;
    }

    const matched = matchTerminalWsPath(urlObj.pathname);
    if (!matched) {
      return false;
    }
    if (matched.invalidEncoding) {
      writeHttpRejection(socket, 400, "Bad Request", {}, "Invalid URL encoding");
      return true;
    }

    const method = String(req?.method || "GET").toUpperCase();
    if (method !== "GET") {
      writeHttpRejection(socket, 405, "Method Not Allowed");
      return true;
    }

    const upgradeHdr = String(req?.headers?.upgrade || "").trim().toLowerCase();
    const connHdr = req?.headers?.connection;
    const versionHdr = String(req?.headers?.["sec-websocket-version"] || "").trim();
    const keyHdr = String(req?.headers?.["sec-websocket-key"] || "").trim();

    if (upgradeHdr !== "websocket" || !hasConnectionUpgradeToken(connHdr)) {
      writeHttpRejection(socket, 400, "Bad Request", {}, "Missing WebSocket upgrade headers");
      return true;
    }
    if (versionHdr !== "13") {
      writeHttpRejection(
        socket,
        426,
        "Upgrade Required",
        { "Sec-WebSocket-Version": "13" },
        "Unsupported Sec-WebSocket-Version",
      );
      return true;
    }
    if (!isValidWebSocketKey(keyHdr)) {
      writeHttpRejection(socket, 400, "Bad Request", {}, "Invalid Sec-WebSocket-Key");
      return true;
    }

    if (typeof authenticateUpgrade === "function") {
      try {
        const authRes = await authenticateUpgrade(req, urlObj, reqOpts);
        if (!authRes || !authRes.ok) {
          const status = Number.isInteger(authRes?.statusCode) ? authRes.statusCode : 401;
          const text = status === 403 ? "Forbidden" : "Unauthorized";
          writeHttpRejection(socket, status, text, {}, authRes?.error || text);
          return true;
        }
      } catch (err) {
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 401;
        writeHttpRejection(socket, status, status === 403 ? "Forbidden" : "Unauthorized", {}, err?.message || "Unauthorized");
        return true;
      }
    }

    if (socket.destroyed) return true;

    const { chatId, termId } = matched;

    if (typeof validateChat === "function") {
      try {
        validateChat(chatId);
      } catch (err) {
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 404;
        writeHttpRejection(socket, status, status === 404 ? "Not Found" : "Bad Request", {}, err?.message || "Chat not found");
        return true;
      }
    }

    // Atomically snapshot ring buffer and subscribe before sending 101 so zero bytes are lost or duplicated
    let conn;
    let subscription;
    try {
      conn = new TerminalWsConnection(socket, {
        chatId,
        termId,
        terminalManager,
        maxPayloadBytes,
        maxMessageBytes,
        maxBacklogBytes,
        pingIntervalMs,
        logger,
        onClose: (c) => {
          connections.delete(c);
        },
      });

      if (typeof terminalManager.subscribeTerminal === "function") {
        subscription = terminalManager.subscribeTerminal(chatId, termId, (ev) => {
          conn.handleTerminalEvent(ev);
        });
      } else {
        const snapshot = terminalManager.getBuffer(chatId, termId);
        const unsub =
          typeof terminalManager.onEvent === "function"
            ? terminalManager.onEvent((ev) => conn.handleTerminalEvent(ev))
            : () => {};
        subscription = { snapshot, unsubscribe: unsub };
      }
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 404;
      writeHttpRejection(
        socket,
        status,
        status === 404 ? "Not Found" : "Internal Server Error",
        {},
        err?.message || "Terminal session not found",
      );
      return true;
    }

    if (socket.destroyed) {
      subscription.unsubscribe?.();
      return true;
    }

    const acceptKey = computeAcceptKey(keyHdr);
    const responseHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
      "",
      "",
    ].join("\r\n");

    try {
      socket.write(responseHeaders);
    } catch {
      subscription.unsubscribe?.();
      try {
        socket.destroy();
      } catch {}
      return true;
    }

    connections.add(conn);
    conn.start({
      snapshot: subscription.snapshot,
      unsubscribe: subscription.unsubscribe,
      head,
    });
    return true;
  };

  const attachServer = (httpServer, reqOpts = {}) => {
    if (!httpServer || typeof httpServer.on !== "function") return () => {};
    const onUpgrade = (req, socket, head) => {
      Promise.resolve(handleUpgrade(req, socket, head, reqOpts))
        .then((handled) => {
          if (!handled && !socket.destroyed && httpServer.listenerCount("upgrade") <= 1) {
            writeHttpRejection(socket, 404, "Not Found", {}, "WebSocket endpoint not found");
          }
        })
        .catch((err) => {
          logger?.error?.(`[terminal-ws] upgrade error: ${err?.message || err}`);
          if (!socket.destroyed) {
            writeHttpRejection(socket, 500, "Internal Server Error");
          }
        });
    };
    httpServer.on("upgrade", onUpgrade);
    return () => {
      httpServer.removeListener("upgrade", onUpgrade);
    };
  };

  const closeAll = (code = 1001, reason = "Server shutting down") => {
    for (const conn of [...connections]) {
      try {
        conn.close(code, reason);
      } catch {
        conn.terminate();
      }
    }
    connections.clear();
  };

  return {
    handleUpgrade,
    attachServer,
    closeAll,
    getConnectionCount: () => connections.size,
  };
}

export default createTerminalWsServer;
