#!/usr/bin/env node
/**
 * Standalone Stdio MCP Server (Zero External Dependencies).
 *
 * Implements MCP JSON-RPC 2.0 over stdio NDJSON (`initialize`,
 * `notifications/initialized`, `tools/list`, `tools/call`, `ping`), validates
 * every tool argument upfront (`checkedByTheApp` semantics), and forwards
 * validated calls to the host over the owner-only Unix Domain Socket.
 *
 * All diagnostic logs go to stderr — stdout carries strictly JSON-RPC frames.
 */

import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LOCAL_MCP_TOOLS, validateToolArguments } from "./local-mcp-tools.mjs";

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
export const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = Object.freeze({
  name: "agent-workbench-local-mcp",
  version: "0.1.0",
});
const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

function toolTextResult(payload, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
      },
    ],
    isError: Boolean(isError),
  };
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

export function forwardToUnixSocket(
  socketPath,
  rpcRequest,
  { timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS, maxLineBytes = DEFAULT_MAX_LINE_BYTES } = {},
) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");
    let settled = false;
    let buffer = "";

    const finish = (err, response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      if (err) reject(err);
      else resolve(response);
    };

    const timer = setTimeout(() => {
      const err = new Error(`Host MCP socket timed out after ${timeoutMs}ms`);
      err.code = "HOST_SOCKET_TIMEOUT";
      finish(err);
    }, timeoutMs);
    timer.unref?.();

    socket.once("error", (err) => {
      const wrapped = new Error(`Failed to reach host MCP socket (${socketPath}): ${err?.code || err?.message}`);
      wrapped.code = err?.code || "HOST_SOCKET_UNAVAILABLE";
      finish(wrapped);
    });

    socket.once("connect", () => {
      socket.write(`${JSON.stringify(rpcRequest)}\n`, "utf8");
    });

    socket.on("data", (chunk) => {
      buffer += chunk;
      const idx = buffer.indexOf("\n");
      if (idx < 0) {
        if (Buffer.byteLength(buffer, "utf8") > maxLineBytes) {
          const err = new Error(`Host MCP response exceeded ${maxLineBytes} bytes`);
          err.code = "HOST_RESPONSE_TOO_LARGE";
          finish(err);
        }
        return;
      }
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      try {
        const parsed = JSON.parse(line);
        finish(null, parsed);
      } catch (err) {
        const wrapped = new Error(`Malformed JSON response from host MCP socket: ${err?.message || err}`);
        wrapped.code = "HOST_MALFORMED_RESPONSE";
        finish(wrapped);
      }
    });

    socket.once("end", () => {
      if (!settled) {
        const err = new Error("Host MCP socket closed before sending a response");
        err.code = "HOST_SOCKET_CLOSED";
        finish(err);
      }
    });
  });
}

export function createLocalMcpMessageHandler({
  socketPath,
  timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
  forwardFn = forwardToUnixSocket,
} = {}) {
  let initialized = false;
  let nextForwardId = 1;

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return jsonRpcError(msg?.id ?? null, -32600, "Invalid Request");
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      if (method === "notifications/initialized") initialized = true;
      return isNotification ? null : jsonRpcResult(id, {});
    }
    if (isNotification) return null;

    if (method === "initialize") {
      const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
      initialized = true;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
    }
    if (method === "ping") {
      return jsonRpcResult(id, {});
    }
    if (method === "tools/list") {
      return jsonRpcResult(id, { tools: LOCAL_MCP_TOOLS });
    }
    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      const validation = validateToolArguments(toolName, params?.arguments);
      if (!validation.valid) {
        return jsonRpcResult(id, toolTextResult(validation, true));
      }
      if (!socketPath) {
        return jsonRpcResult(
          id,
          toolTextResult(
            {
              ok: false,
              code: "HOST_SOCKET_NOT_CONFIGURED",
              message: "No host MCP Unix socket path was configured",
              suggestion: "Pass --socket <path> or set WORKBENCH_MCP_SOCKET.",
            },
            true,
          ),
        );
      }
      const forwardId = nextForwardId++;
      try {
        const rpcRes = await forwardFn(
          socketPath,
          {
            jsonrpc: "2.0",
            id: forwardId,
            method: "tools/call",
            params: { name: toolName, arguments: validation.args },
          },
          { timeoutMs },
        );
        if (rpcRes?.error) {
          return jsonRpcError(id, rpcRes.error.code ?? -32603, rpcRes.error.message ?? "Host error", rpcRes.error.data);
        }
        return jsonRpcResult(id, rpcRes?.result ?? toolTextResult({ ok: false, code: "EMPTY_HOST_RESULT" }, true));
      } catch (err) {
        return jsonRpcResult(
          id,
          toolTextResult(
            {
              ok: false,
              code: err?.code || "HOST_SOCKET_UNAVAILABLE",
              message: err?.message || String(err),
              suggestion: "Ensure the Agent Workbench host is running and the socket path is accessible.",
              initialized,
            },
            true,
          ),
        );
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  };
}

export function parseCliOptions(argv = process.argv.slice(2), env = process.env) {
  let socketPath = String(env.WORKBENCH_MCP_SOCKET || "").trim();
  let dataDir = String(env.WORKBENCH_DATA_DIR || "").trim();
  let timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--socket" && i + 1 < argv.length) {
      socketPath = String(argv[++i]).trim();
    } else if (arg.startsWith("--socket=")) {
      socketPath = arg.slice("--socket=".length).trim();
    } else if (arg === "--data-dir" && i + 1 < argv.length) {
      dataDir = String(argv[++i]).trim();
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length).trim();
    } else if (arg === "--timeout-ms" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) timeoutMs = Math.round(parsed);
    }
  }
  if (!socketPath && dataDir) {
    socketPath = path.join(path.resolve(dataDir), "state", "workbench-mcp.sock");
  }
  return { socketPath: socketPath ? path.resolve(socketPath) : "", timeoutMs };
}

export function startStdioServer({
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  socketPath,
  timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
} = {}) {
  const handleMessage = createLocalMcpMessageHandler({ socketPath, timeoutMs });
  let buffer = "";
  let inFlight = Promise.resolve();

  const writeFrame = (frame) => {
    if (frame === null || frame === undefined) return;
    output.write(`${JSON.stringify(frame)}\n`, "utf8");
  };

  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, "utf8") > maxLineBytes && !buffer.includes("\n")) {
      buffer = "";
      writeFrame(jsonRpcError(null, -32600, `Input line exceeds ${maxLineBytes} bytes`));
      return;
    }
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const rawLine = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!rawLine) continue;
      if (Buffer.byteLength(rawLine, "utf8") > maxLineBytes) {
        writeFrame(jsonRpcError(null, -32600, `Input line exceeds ${maxLineBytes} bytes`));
        continue;
      }
      let msg;
      try {
        msg = JSON.parse(rawLine);
      } catch {
        writeFrame(jsonRpcError(null, -32700, "Parse error"));
        continue;
      }
      inFlight = inFlight
        .then(async () => {
          const response = await handleMessage(msg);
          writeFrame(response);
        })
        .catch((err) => {
          errorOutput.write(`[local-mcp-server] unexpected error: ${err?.stack || err}\n`);
          if (msg?.id !== undefined) {
            writeFrame(jsonRpcError(msg.id, -32603, err?.message || "Internal error"));
          }
        });
    }
  });

  input.on("end", () => {
    inFlight.finally(() => {
      if (input === process.stdin) process.exitCode = 0;
    });
  });

  return { handleMessage };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliOptions();
  startStdioServer(opts);
}
