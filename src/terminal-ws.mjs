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
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_PAYLOAD_BYTES,
  DEFAULT_MAX_SOCKET_BACKLOG_BYTES,
  DEFAULT_PING_INTERVAL_MS,
  WS_GUID,
  WS_OPCODES,
  WsConnection,
  computeAcceptKey,
  encodeWsFrame,
  ensureSocketErrorGuard,
  validateUpgradeHeaders,
  writeHttpRejection,
  writeUpgradeHandshake,
} from "./ws-codec.mjs";

export {
  WS_GUID,
  WS_OPCODES,
  DEFAULT_MAX_PAYLOAD_BYTES,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_SOCKET_BACKLOG_BYTES,
  DEFAULT_PING_INTERVAL_MS,
  computeAcceptKey,
  encodeWsFrame,
};

const TERMINAL_WS_ROUTE_RE = /^\/ws\/chats\/([^/]+)\/terminals\/([^/]+)$/;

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
  constructor(
    socket,
    {
      chatId,
      termId,
      terminalManager,
      maxPayloadBytes,
      maxMessageBytes,
      maxBacklogBytes,
      pingIntervalMs,
      onClose,
      logger,
    },
  ) {
    this.socket = socket;
    this.chatId = chatId;
    this.termId = termId;
    this.terminalManager = terminalManager;
    this.onClose = onClose;
    this.logger = logger;
    this.unsubscribe = null;
    this.closed = false;

    this.ws = new WsConnection(socket, {
      maxPayloadBytes,
      maxMessageBytes,
      maxBacklogBytes,
      pingIntervalMs,
      logger,
      onMessage: (opcode, payload) => this._handleMessage(opcode, payload),
      onBacklogExceeded: (_ws, backlogBytes) => {
        this.logger?.warn?.(
          `[terminal-ws] closing slow client (${this.chatId}/${this.termId}, backlog=${backlogBytes})`,
        );
        this.terminate();
      },
      onClose: () => this._cleanup(),
    });
  }

  start({ snapshot, unsubscribe, head }) {
    this.unsubscribe = unsubscribe;
    this.ws.attach();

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

    if (head && head.length > 0) {
      this.ws.feed(head);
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

  sendJson(obj) {
    return this.ws.sendJson(obj);
  }

  close(code = 1000, reason = "") {
    this.ws.close(code, reason);
  }

  terminate() {
    this.ws.terminate();
  }

  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    if (this.unsubscribe) {
      try {
        this.unsubscribe();
      } catch {
        // Ignore
      }
      this.unsubscribe = null;
    }
    this.onClose?.(this);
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
    ensureSocketErrorGuard(socket);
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

    const headerCheck = validateUpgradeHeaders(req);
    if (!headerCheck.ok) {
      writeHttpRejection(
        socket,
        headerCheck.statusCode,
        headerCheck.statusText,
        headerCheck.extraHeaders,
        headerCheck.body,
      );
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
        writeHttpRejection(
          socket,
          status,
          status === 403 ? "Forbidden" : "Unauthorized",
          {},
          err?.message || "Unauthorized",
        );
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
        writeHttpRejection(
          socket,
          status,
          status === 404 ? "Not Found" : "Bad Request",
          {},
          err?.message || "Chat not found",
        );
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

    if (!writeUpgradeHandshake(socket, headerCheck.key)) {
      subscription.unsubscribe?.();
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
      ensureSocketErrorGuard(socket);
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
