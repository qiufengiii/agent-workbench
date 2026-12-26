/**
 * Owner-Only Local Unix Domain Socket Bridge for MCP Tool Handlers.
 *
 * Listens on `<dataDir>/state/workbench-mcp.sock` (mode `0o600`), safely cleans
 * up stale sockets before binding, and serves NDJSON JSON-RPC 2.0 requests for
 * the standalone stdio MCP server (`src/mcp/local-mcp-server.mjs`).
 *
 * Pure Node.js 22+ ESM — zero external dependencies.
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  LOCAL_MCP_TOOLS,
  MCP_HANDLER_MAP,
  MCP_TOOL_NAMES,
  validateToolArguments,
} from "./local-mcp-tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MCP_SERVER_SCRIPT = path.resolve(__dirname, "local-mcp-server.mjs");
export const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_SOCKET_PATH_BYTES = process.platform === "darwin" ? 103 : 107;

function escapeTomlString(str) {
  return JSON.stringify(String(str));
}

export function buildMcpClientSnippets({
  socketPath,
  serverScriptPath = DEFAULT_MCP_SERVER_SCRIPT,
  nodeCommand = "node",
} = {}) {
  const args = [serverScriptPath, "--socket", socketPath];
  const serverEntry = { command: nodeCommand, args };
  return {
    claudeCode: {
      config: { mcpServers: { "agent-workbench": serverEntry } },
      cli: `claude mcp add agent-workbench -- ${JSON.stringify(nodeCommand)} ${JSON.stringify(serverScriptPath)} --socket ${JSON.stringify(socketPath)}`,
    },
    codex: {
      toml: [
        "[mcp_servers.agent_workbench]",
        `command = ${escapeTomlString(nodeCommand)}`,
        `args = [${args.map(escapeTomlString).join(", ")}]`,
      ].join("\n"),
    },
    agy: {
      config: { mcpServers: { "agent-workbench": serverEntry } },
    },
  };
}

function probeSocketAlive(socketPath, timeoutMs = 300) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let settled = false;
    const finish = (err, alive) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners();
      sock.destroy();
      if (err) reject(err);
      else resolve(alive);
    };
    const timer = setTimeout(() => finish(null, false), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => finish(null, true));
    sock.once("error", (err) => {
      if (err?.code === "ECONNREFUSED" || err?.code === "ENOENT" || err?.code === "ECONNRESET") {
        finish(null, false);
      } else {
        finish(err, false);
      }
    });
  });
}

function makeJsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function makeJsonRpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

function formatToolResponse(data, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
    isError: Boolean(isError),
  };
}

export class LocalMcpSocketServer {
  constructor({
    dataDir = "",
    socketPath = "",
    handlers = {},
    deliveryJournal = null,
    serverScriptPath = DEFAULT_MCP_SERVER_SCRIPT,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    logger = null,
  } = {}) {
    if (!socketPath && (!dataDir || typeof dataDir !== "string" || !dataDir.trim())) {
      throw new Error("LocalMcpSocketServer requires either dataDir or socketPath");
    }
    this.dataDir = dataDir ? path.resolve(dataDir) : "";
    this.socketPath = socketPath
      ? path.resolve(socketPath)
      : path.join(this.dataDir, "state", "workbench-mcp.sock");
    this.handlers = handlers && typeof handlers === "object" ? { ...handlers } : {};
    this.deliveryJournal = deliveryJournal || null;
    this.serverScriptPath = path.resolve(serverScriptPath);
    const limit = Number(maxLineBytes);
    this.maxLineBytes = Number.isFinite(limit) && limit >= 1024 ? Math.floor(limit) : DEFAULT_MAX_LINE_BYTES;
    this._logger = logger;

    this._server = null;
    this._sockets = new Set();
    this._listening = false;
    this._socketInode = null;
  }

  _assertSocketPathLength() {
    const byteLen = Buffer.byteLength(this.socketPath, "utf8");
    if (byteLen > MAX_SOCKET_PATH_BYTES) {
      const err = new Error(
        `Unix socket path exceeds OS limit (${byteLen} > ${MAX_SOCKET_PATH_BYTES} bytes): ${this.socketPath}`,
      );
      err.code = "SOCKET_PATH_TOO_LONG";
      throw err;
    }
  }

  async _prepareSocketPath() {
    this._assertSocketPathLength();
    const dir = path.dirname(this.socketPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    let stat;
    try {
      stat = fs.lstatSync(this.socketPath);
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    if (!stat.isSocket()) {
      const err = new Error(`Refusing to remove non-socket path: ${this.socketPath}`);
      err.code = "REFUSING_TO_UNLINK_NON_SOCKET";
      throw err;
    }
    const alive = await probeSocketAlive(this.socketPath);
    if (alive) {
      const err = new Error(`MCP socket is already in use: ${this.socketPath}`);
      err.code = "SOCKET_ALREADY_IN_USE";
      throw err;
    }
    try {
      fs.unlinkSync(this.socketPath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  async start() {
    if (this._listening) return this.getStatus();
    await this._prepareSocketPath();

    const server = net.createServer((socket) => this._handleConnection(socket));
    this._server = server;
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });

    try {
      fs.chmodSync(this.socketPath, 0o600);
      this._socketInode = fs.lstatSync(this.socketPath).ino;
    } catch (err) {
      await new Promise((resolve) => server.close(() => resolve()));
      this._server = null;
      throw err;
    }
    this._listening = true;
    server.on("error", (err) => {
      this._logger?.warn?.(`[local-mcp-socket] server error: ${err?.message || err}`);
    });
    return this.getStatus();
  }

  _handleConnection(socket) {
    this._sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let closed = false;

    const writeLine = (obj) => {
      if (closed || socket.destroyed || socket.writableEnded) return;
      socket.write(`${JSON.stringify(obj)}\n`, "utf8");
    };

    const processLine = async (line) => {
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        writeLine(makeJsonRpcError(null, -32700, "Parse error"));
        return;
      }
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
        writeLine(makeJsonRpcError(msg?.id ?? null, -32600, "Invalid Request"));
        return;
      }
      if (msg.id === undefined) return;
      const response = await this._dispatchRpc(msg);
      writeLine(response);
    };

    socket.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > this.maxLineBytes && !buffer.includes("\n")) {
        buffer = "";
        writeLine(makeJsonRpcError(null, -32600, `Request line exceeds ${this.maxLineBytes} bytes`));
        socket.end();
        return;
      }
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const rawLine = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (Buffer.byteLength(rawLine, "utf8") > this.maxLineBytes) {
          writeLine(makeJsonRpcError(null, -32600, `Request line exceeds ${this.maxLineBytes} bytes`));
          continue;
        }
        processLine(rawLine).catch((err) => {
          writeLine(makeJsonRpcError(null, -32603, err?.message || "Internal error"));
        });
      }
    });

    const onClose = () => {
      closed = true;
      this._sockets.delete(socket);
    };
    socket.on("close", onClose);
    socket.on("error", onClose);
  }

  async _dispatchRpc(msg) {
    const { id, method, params } = msg;
    if (method === "ping") {
      return makeJsonRpcResult(id, {});
    }
    if (method === "tools/list") {
      return makeJsonRpcResult(id, { tools: LOCAL_MCP_TOOLS });
    }
    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      const validation = validateToolArguments(toolName, params?.arguments);
      if (!validation.valid) {
        return makeJsonRpcResult(id, formatToolResponse(validation, true));
      }
      const outcome = await this._invokeTool(toolName, validation.args);
      return makeJsonRpcResult(id, formatToolResponse(outcome.data, outcome.isError));
    }
    return makeJsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  async _invokeTool(toolName, args) {
    const handlerKey = MCP_HANDLER_MAP[toolName];
    const handler = handlerKey ? this.handlers[handlerKey] : null;
    if (typeof handler !== "function") {
      return {
        isError: true,
        data: {
          ok: false,
          code: "HANDLER_NOT_CONFIGURED",
          message: `Host handler "${handlerKey || toolName}" is not configured`,
        },
      };
    }

    if (toolName === "workbench_send_message" && args.requestId && this.deliveryJournal) {
      let attempt;
      try {
        attempt = this.deliveryJournal.beginAttempt({
          requestId: args.requestId,
          chatId: args.chatId,
          targetMemberId: args.targetMemberId || "",
          delivery: args.delivery || "queue",
          sender: args.sender || "local-mcp",
          payload: { text: args.text },
        });
      } catch (err) {
        return {
          isError: true,
          data: {
            ok: false,
            code: err?.code || "REQUEST_ID_ERROR",
            message: err?.message || String(err),
            requestId: args.requestId,
            ...(err?.existingState ? { existingState: err.existingState } : {}),
          },
        };
      }
      if (attempt.duplicate) {
        return {
          isError: false,
          data: {
            ok: true,
            duplicate: true,
            receipt: attempt.receipt,
          },
        };
      }
      try {
        const result = await handler(args);
        const receipt = this.deliveryJournal.markDelivered(args.requestId, {
          turnId: result?.turnId ?? null,
          channel: result?.channel ?? "local-mcp",
        });
        return {
          isError: false,
          data: { ok: true, duplicate: false, receipt, result },
        };
      } catch (err) {
        const receipt = this.deliveryJournal.markFailed(args.requestId, {
          code: err?.code || "SEND_FAILED",
          reason: err?.message || String(err),
        });
        return {
          isError: true,
          data: {
            ok: false,
            code: err?.code || "SEND_FAILED",
            message: err?.message || String(err),
            receipt,
          },
        };
      }
    }

    try {
      const result = await handler(args);
      return { isError: false, data: result };
    } catch (err) {
      return {
        isError: true,
        data: {
          ok: false,
          code: err?.code || "TOOL_EXECUTION_FAILED",
          message: err?.message || String(err),
          ...(err?.cooldownUntil !== undefined ? { cooldownUntil: err.cooldownUntil } : {}),
          ...(err?.cooldownRemainingMs !== undefined
            ? { cooldownRemainingMs: err.cooldownRemainingMs }
            : {}),
          ...(err?.cooldownReason !== undefined ? { cooldownReason: err.cooldownReason } : {}),
          ...(err?.cooldown !== undefined ? { cooldown: err.cooldown } : {}),
        },
      };
    }
  }

  getStatus() {
    return {
      enabled: Boolean(this._listening),
      socketPath: this.socketPath,
      tools: [...MCP_TOOL_NAMES],
      clientSnippets: buildMcpClientSnippets({
        socketPath: this.socketPath,
        serverScriptPath: this.serverScriptPath,
      }),
    };
  }

  async close() {
    for (const sock of Array.from(this._sockets)) {
      sock.destroy();
    }
    this._sockets.clear();
    const server = this._server;
    this._server = null;
    const wasListening = this._listening;
    const expectedInode = this._socketInode;
    this._listening = false;
    this._socketInode = null;
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (wasListening && expectedInode !== null) {
      try {
        const stat = fs.lstatSync(this.socketPath);
        if (stat.isSocket() && stat.ino === expectedInode) {
          fs.unlinkSync(this.socketPath);
        }
      } catch (err) {
        if (err?.code !== "ENOENT") {
          this._logger?.warn?.(`[local-mcp-socket] failed to unlink socket: ${err?.message || err}`);
        }
      }
    }
  }
}

export default LocalMcpSocketServer;
