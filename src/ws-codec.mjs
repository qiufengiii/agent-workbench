/**
 * Zero-dependency RFC 6455 WebSocket handshake, framing codec, and connection base.
 *
 * Shared by terminal PTY streaming (`src/terminal-ws.mjs`) and remote native
 * browser video/control streaming (`src/browser-stream-ws.mjs`).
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

export function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash("sha1")
    .update(`${String(secWebSocketKey || "").trim()}${WS_GUID}`)
    .digest("base64");
}

/**
 * Encode an unmasked (server -> client) or optionally masked (client / test) RFC 6455 frame.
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
    const m0 = keyBuf[0];
    const m1 = keyBuf[1];
    const m2 = keyBuf[2];
    const m3 = keyBuf[3];
    let i = 0;
    const aligned = len & ~3;
    for (; i < aligned; i += 4) {
      frame[offset + i] = data[i] ^ m0;
      frame[offset + i + 1] = data[i + 1] ^ m1;
      frame[offset + i + 2] = data[i + 2] ^ m2;
      frame[offset + i + 3] = data[i + 3] ^ m3;
    }
    for (; i < len; i++) {
      frame[offset + i] = data[i] ^ keyBuf[i & 3];
    }
  } else if (len > 0) {
    data.copy(frame, offset);
  }

  return frame;
}

export function encodeClosePayload(code = 1000, reason = "") {
  const reasonBuf = reason ? Buffer.from(String(reason), "utf8").subarray(0, 123) : Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length);
  buf.writeUInt16BE(code & 0xffff, 0);
  if (reasonBuf.length > 0) {
    reasonBuf.copy(buf, 2);
  }
  return buf;
}

export function isValidCloseCode(code) {
  return (
    code === 1000 ||
    code === 1001 ||
    code === 1002 ||
    code === 1003 ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999)
  );
}

export function hasConnectionUpgradeToken(headerValue) {
  const raw = String(headerValue || "");
  if (!raw) return false;
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .includes("upgrade");
}

export function isValidWebSocketKey(key) {
  const raw = String(key || "").trim();
  if (!raw || raw.length > 64) return false;
  if (!/^[A-Za-z0-9+/]+=*$/.test(raw)) return false;
  try {
    return Buffer.from(raw, "base64").length === 16;
  } catch {
    return false;
  }
}

export function validateUpgradeHeaders(req) {
  const method = String(req?.method || "GET").toUpperCase();
  if (method !== "GET") {
    return {
      ok: false,
      statusCode: 405,
      statusText: "Method Not Allowed",
      extraHeaders: {},
      body: "",
    };
  }

  const upgradeHdr = String(req?.headers?.upgrade || "").trim().toLowerCase();
  const connHdr = req?.headers?.connection;
  const versionHdr = String(req?.headers?.["sec-websocket-version"] || "").trim();
  const keyHdr = String(req?.headers?.["sec-websocket-key"] || "").trim();

  if (upgradeHdr !== "websocket" || !hasConnectionUpgradeToken(connHdr)) {
    return {
      ok: false,
      statusCode: 400,
      statusText: "Bad Request",
      extraHeaders: {},
      body: "Missing WebSocket upgrade headers",
    };
  }
  if (versionHdr !== "13") {
    return {
      ok: false,
      statusCode: 426,
      statusText: "Upgrade Required",
      extraHeaders: { "Sec-WebSocket-Version": "13" },
      body: "Unsupported Sec-WebSocket-Version",
    };
  }
  if (!isValidWebSocketKey(keyHdr)) {
    return {
      ok: false,
      statusCode: 400,
      statusText: "Bad Request",
      extraHeaders: {},
      body: "Invalid Sec-WebSocket-Key",
    };
  }

  return { ok: true, key: keyHdr };
}

const SOCKET_ERROR_GUARD_ATTACHED = Symbol("wsSocketErrorGuardAttached");

function noopSocketErrorHandler() {}

/**
 * Ensure a raw upgraded or closing socket always has an `'error'` listener so
 * peer TCP RST (`ECONNRESET`/`EPIPE`) during upgrade, rejection, or half-closed
 * teardown never triggers an uncaught exception.
 */
export function ensureSocketErrorGuard(socket) {
  if (!socket || typeof socket.on !== "function") return;
  if (socket.closed) return;
  const existing = typeof socket.listeners === "function" ? socket.listeners("error") : null;
  if (!existing || !existing.includes(noopSocketErrorHandler)) {
    socket.on("error", noopSocketErrorHandler);
  }
  if (!socket[SOCKET_ERROR_GUARD_ATTACHED] && typeof socket.once === "function") {
    socket[SOCKET_ERROR_GUARD_ATTACHED] = true;
    socket.once("close", () => {
      socket.removeListener?.("error", noopSocketErrorHandler);
      socket[SOCKET_ERROR_GUARD_ATTACHED] = false;
    });
  }
}

export function writeHttpRejection(socket, statusCode, statusText, extraHeaders = {}, body = "") {
  if (!socket) return;
  ensureSocketErrorGuard(socket);
  if (socket.destroyed) return;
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

export function writeUpgradeHandshake(socket, secWebSocketKey) {
  if (!socket) return false;
  ensureSocketErrorGuard(socket);
  if (socket.destroyed) return false;
  const acceptKey = computeAcceptKey(secWebSocketKey);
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
    return true;
  } catch {
    try {
      socket.destroy();
    } catch {}
    return false;
  }
}

/**
 * Reusable RFC 6455 server-side WebSocket connection supporting TEXT, BINARY,
 * PING, PONG, CLOSE, fragmentation reassembly, and linear-time buffering for
 * multi-megabyte binary frames.
 */
export class WsConnection {
  constructor(
    socket,
    {
      maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
      maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
      maxBacklogBytes = DEFAULT_MAX_SOCKET_BACKLOG_BYTES,
      pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
      requireMask = true,
      onMessage = null,
      onClose = null,
      onBacklogExceeded = null,
      logger = null,
    } = {},
  ) {
    this.socket = socket;
    this.maxPayloadBytes = maxPayloadBytes;
    this.maxMessageBytes = maxMessageBytes;
    this.maxBacklogBytes = maxBacklogBytes;
    this.pingIntervalMs = pingIntervalMs;
    this.requireMask = requireMask;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.onBacklogExceeded = onBacklogExceeded;
    this.logger = logger;

    this.closed = false;
    this.attached = false;
    this.closeFrameSent = false;
    this.isAlive = true;
    this.pingTimer = null;

    // Receive buffer chunks (avoids O(N^2) copies when multi-MB frames arrive in TCP segments)
    this._rxChunks = [];
    this._rxTotalBytes = 0;
    this._rxNeededBytes = 2;

    // Fragmentation reassembly state
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;

    this._onData = (chunk) => this.feed(chunk);
    this._onSocketClose = () => this._cleanup();
    this._onSocketError = () => this._cleanup();
    this._onSocketEnd = () => {
      if (!this.closed) {
        this.close(1000);
      }
    };
  }

  attach() {
    if (this.attached || this.closed) return;
    this.attached = true;

    ensureSocketErrorGuard(this.socket);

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
  }

  start(head = null) {
    this.attach();
    if (head && head.length > 0) {
      this.feed(head);
    }
  }

  getWritableLength() {
    if (!this.socket) return 0;
    return Number(this.socket.writableLength || 0);
  }

  writeFrame(frame, { ignoreBacklog = false } = {}) {
    if (this.closed || !this.socket || this.socket.destroyed || !this.socket.writable) {
      return false;
    }
    if (!ignoreBacklog && this.maxBacklogBytes > 0 && this.getWritableLength() > this.maxBacklogBytes) {
      if (typeof this.onBacklogExceeded === "function") {
        this.onBacklogExceeded(this, this.getWritableLength());
      } else {
        this.terminate();
      }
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

  sendText(text, opts) {
    const payload = Buffer.isBuffer(text) ? text : Buffer.from(String(text ?? ""), "utf8");
    return this.writeFrame(encodeWsFrame(WS_OPCODES.TEXT, payload), opts);
  }

  sendJson(obj, opts) {
    const payload = Buffer.from(JSON.stringify(obj), "utf8");
    return this.writeFrame(encodeWsFrame(WS_OPCODES.TEXT, payload), opts);
  }

  sendBinary(payload, opts) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    return this.writeFrame(encodeWsFrame(WS_OPCODES.BINARY, buf), opts);
  }

  sendPing(payload = Buffer.alloc(0)) {
    return this.writeFrame(encodeWsFrame(WS_OPCODES.PING, payload));
  }

  sendPong(payload = Buffer.alloc(0)) {
    return this.writeFrame(encodeWsFrame(WS_OPCODES.PONG, payload));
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
    if (this.socket && this.attached) {
      this.socket.removeListener("data", this._onData);
      this.socket.removeListener("close", this._onSocketClose);
      this.socket.removeListener("error", this._onSocketError);
      this.socket.removeListener("end", this._onSocketEnd);
    }
    ensureSocketErrorGuard(this.socket);
    this._rxChunks = [];
    this._rxTotalBytes = 0;
    this._rxNeededBytes = 2;
    this._fragChunks = [];
    this._fragBytes = 0;
    this._fragOpcode = null;
    this.onClose?.(this);
  }

  feed(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return;
    this.isAlive = true;

    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this._rxChunks.push(incoming);
    this._rxTotalBytes += incoming.length;

    if (this._rxTotalBytes < this._rxNeededBytes) {
      return;
    }

    const buf =
      this._rxChunks.length === 1 ? this._rxChunks[0] : Buffer.concat(this._rxChunks, this._rxTotalBytes);
    this._rxChunks = [];
    this._rxTotalBytes = 0;
    this._rxNeededBytes = 2;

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
      if (this.requireMask && !masked) {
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
        if (buf.length - cursor < 2) {
          this._rxNeededBytes = cursor + 2 - offset;
          break;
        }
        payloadLen = buf.readUInt16BE(cursor);
        cursor += 2;
      } else if (payloadLen === 127) {
        if (buf.length - cursor < 8) {
          this._rxNeededBytes = cursor + 8 - offset;
          break;
        }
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

      const maskLen = masked ? 4 : 0;
      const frameEnd = cursor + maskLen + payloadLen;
      if (buf.length < frameEnd) {
        this._rxNeededBytes = frameEnd - offset;
        break;
      }

      let payload;
      const payloadStart = cursor + maskLen;
      if (masked) {
        const mask0 = buf[cursor];
        const mask1 = buf[cursor + 1];
        const mask2 = buf[cursor + 2];
        const mask3 = buf[cursor + 3];
        payload = Buffer.allocUnsafe(payloadLen);
        let i = 0;
        const aligned = payloadLen & ~3;
        for (; i < aligned; i += 4) {
          const p = payloadStart + i;
          payload[i] = buf[p] ^ mask0;
          payload[i + 1] = buf[p + 1] ^ mask1;
          payload[i + 2] = buf[p + 2] ^ mask2;
          payload[i + 3] = buf[p + 3] ^ mask3;
        }
        for (; i < payloadLen; i++) {
          const m = (i & 3) === 0 ? mask0 : (i & 3) === 1 ? mask1 : (i & 3) === 2 ? mask2 : mask3;
          payload[i] = buf[payloadStart + i] ^ m;
        }
      } else {
        payload = Buffer.from(buf.subarray(payloadStart, frameEnd));
      }

      offset = frameEnd;
      this._handleFrame(opcode, fin, payload);
    }

    if (!this.closed && offset < buf.length) {
      const remainder = offset === 0 ? buf : Buffer.from(buf.subarray(offset));
      this._rxChunks = [remainder];
      this._rxTotalBytes = remainder.length;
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
      this.close(isValidCloseCode(code) ? code : 1002);
      return;
    }

    // Data frames (support fragmentation per RFC 6455 Section 5.4)
    if (opcode === WS_OPCODES.TEXT || opcode === WS_OPCODES.BINARY) {
      if (this._fragOpcode !== null) {
        this.close(1002, "Unexpected new data frame during fragmentation");
        return;
      }
      if (fin) {
        this.onMessage?.(opcode, payload, this);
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
        this.onMessage?.(fullOpcode, fullPayload, this);
      }
    }
  }
}
