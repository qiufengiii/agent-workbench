import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DeliveryJournal } from "../src/runtime/delivery-journal.mjs";
import { LocalMcpSocketServer } from "../src/mcp/local-mcp-socket.mjs";
import { MCP_TOOL_NAMES, validateToolArguments } from "../src/mcp/local-mcp-tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = path.resolve(__dirname, "../src/mcp/local-mcp-server.mjs");

function makeShortTempDir(prefix = "wb-mcp-") {
  // Keep Unix socket paths comfortably below the 104-byte macOS sun_path limit
  return fs.mkdtempSync(path.join("/tmp", prefix));
}

function createStdioMcpClient(socketPath) {
  const child = spawn(process.execPath, [SERVER_SCRIPT, "--socket", socketPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  const pending = new Map();
  let nextId = 1;

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });

  const request = (method, params = undefined) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} (stderr=${stderr})`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const frame = params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
      child.stdin.write(`${JSON.stringify(frame)}\n`, "utf8");
    });

  const notify = (method, params = undefined) => {
    const frame = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    child.stdin.write(`${JSON.stringify(frame)}\n`, "utf8");
  };

  const close = () =>
    new Promise((resolve) => {
      child.once("close", () => resolve({ stderr }));
      child.stdin.end();
    });

  return { child, request, notify, close };
}

test("semantic validator reports all invalid fields and suggestions in a single pass", () => {
  const res = validateToolArguments("workbench_send_message", {
    chatId: "",
    text: 12345,
    requestId: "",
    delivery: "instant",
    extraField: true,
  });
  assert.equal(res.valid, false);
  assert.equal(res.checkedByTheApp, true);
  const fields = res.errors.map((e) => e.field);
  assert.ok(fields.includes("chatId"));
  assert.ok(fields.includes("text"));
  assert.ok(fields.includes("requestId"));
  assert.ok(fields.includes("delivery"));
  assert.ok(fields.includes("extraField"));
  for (const err of res.errors) {
    assert.ok(typeof err.suggestion === "string" && err.suggestion.length > 0);
  }

  const listConflict = validateToolArguments("workbench_list_chats", {
    scope: "list",
    activeChatId: "c1",
    limit: 999,
  });
  assert.equal(listConflict.valid, false);
  assert.deepEqual(
    listConflict.errors.map((e) => e.code).sort(),
    ["CONFLICTING_OPTIONS", "OUT_OF_RANGE"],
  );

  const luStatusBad = validateToolArguments("workbench_locked_use_status", { extra: true });
  assert.equal(luStatusBad.valid, false);
  assert.equal(luStatusBad.errors[0].code, "UNKNOWN_FIELD");

  const luAcqBad = validateToolArguments("workbench_locked_use_acquire", {
    chatId: " ",
    ttlMinutes: 0,
    bogus: 1,
  });
  assert.equal(luAcqBad.valid, false);
  const luFields = luAcqBad.errors.map((e) => e.field);
  assert.ok(luFields.includes("chatId"));
  assert.ok(luFields.includes("memberId"));
  assert.ok(luFields.includes("ttlMinutes"));
  assert.ok(luFields.includes("bogus"));

  const luRelOk = validateToolArguments("workbench_locked_use_release", {
    chatId: "chat_1",
    memberId: "mem_1",
    leaseId: "agent_gui:chat_1:mem_1",
    reason: "done",
  });
  assert.equal(luRelOk.valid, true);
  assert.deepEqual(luRelOk.args, {
    chatId: "chat_1",
    memberId: "mem_1",
    leaseId: "agent_gui:chat_1:mem_1",
    reason: "done",
  });
});

test("LocalMcpSocketServer enforces 0o600 permissions, cleans stale socket, and exposes client snippets", async () => {
  const dataDir = makeShortTempDir();
  const sockPath = path.join(dataDir, "state", "workbench-mcp.sock");
  fs.mkdirSync(path.dirname(sockPath), { recursive: true });

  // Spawn a child listener and SIGKILL it to leave a real stale Unix socket behind
  await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import("node:net").then(({ default: net }) => { const s = net.createServer().listen(${JSON.stringify(sockPath)}, () => console.log("READY")); });`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.once("data", () => {
      child.kill("SIGKILL");
    });
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
  assert.equal(fs.lstatSync(sockPath).isSocket(), true);

  const regularFile = path.join(dataDir, "not-a-socket");
  fs.writeFileSync(regularFile, "keep-me", "utf8");
  const badSrv = new LocalMcpSocketServer({ socketPath: regularFile });
  await assert.rejects(() => badSrv.start(), (e) => e.code === "REFUSING_TO_UNLINK_NON_SOCKET");
  assert.equal(fs.readFileSync(regularFile, "utf8"), "keep-me");

  const socketServer = new LocalMcpSocketServer({
    dataDir,
    handlers: {
      listChats: async () => [{ id: "c1", title: "Demo" }],
    },
  });

  try {
    const status = await socketServer.start();
    assert.equal(status.enabled, true);
    assert.equal(status.socketPath, sockPath);
    assert.deepEqual(status.tools, MCP_TOOL_NAMES);
    assert.ok(status.clientSnippets.claudeCode.config.mcpServers["agent-workbench"]);
    assert.ok(status.clientSnippets.codex.toml.includes("[mcp_servers.agent_workbench]"));
    assert.ok(status.clientSnippets.agy.config.mcpServers["agent-workbench"]);

    const mode = fs.statSync(sockPath).mode & 0o777;
    assert.equal(mode, 0o600, `socket mode must be 0o600, got ${mode.toString(8)}`);

    // Attempting to start a second server on the active socket must fail
    const conflictServer = new LocalMcpSocketServer({ dataDir });
    await assert.rejects(() => conflictServer.start(), (e) => e.code === "SOCKET_ALREADY_IN_USE");
  } finally {
    await socketServer.close();
    assert.equal(fs.existsSync(sockPath), false);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("end-to-end stdio MCP server round-trip over Unix Domain Socket with idempotent send", async () => {
  const dataDir = makeShortTempDir();
  const journal = new DeliveryJournal({ dataDir });
  const sentMessages = [];

  const socketServer = new LocalMcpSocketServer({
    dataDir,
    deliveryJournal: journal,
    handlers: {
      listChats: async (args) => ({ args, chats: [{ id: "chat_1", title: "Alpha" }] }),
      getChat: async (args) => ({ id: args.chatId, members: [{ id: "m1", role: "dev" }], messages: [] }),
      getUsageSummary: async (args) => ({ window: args.window, totalTokens: 12345 }),
      getQuotaStatus: async (args) => ({ provider: args.provider || "all", ok: true }),
      listInbox: async (args) => ({ limit: args.limit ?? 50, items: [{ id: "inb_1", type: "question" }] }),
      sendMessage: async (args) => {
        sentMessages.push(args);
        return { accepted: true, turnId: `turn_${sentMessages.length}`, channel: "local-mcp" };
      },
      getLockedUseStatus: async () => ({
        ok: true,
        enabled: true,
        autoUnlockForAgentGui: true,
        ready: true,
        activeLeaseCount: 0,
      }),
      acquireLockedUse: async (args) => ({
        ok: true,
        leaseId: `agent_gui:${args.chatId}:${args.memberId}`,
        activeLeaseCount: 1,
      }),
      releaseLockedUse: async (args) => ({
        ok: true,
        released: true,
        relocked: true,
        leaseId: args.leaseId || `agent_gui:${args.chatId}:${args.memberId}`,
        activeLeaseCount: 0,
      }),
    },
  });

  const status = await socketServer.start();
  const client = createStdioMcpClient(status.socketPath);

  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "agent-workbench-local-mcp");
    client.notify("notifications/initialized");

    const ping = await client.request("ping");
    assert.deepEqual(ping.result, {});

    const toolsRes = await client.request("tools/list");
    assert.deepEqual(
      toolsRes.result.tools.map((t) => t.name),
      MCP_TOOL_NAMES,
    );

    const parseTool = (rpc) => JSON.parse(rpc.result.content[0].text);

    // Invoke all 5 read tools
    const listRes = await client.request("tools/call", {
      name: "workbench_list_chats",
      arguments: { scope: "light", activeChatId: "chat_1", limit: 10 },
    });
    assert.equal(listRes.result.isError, false);
    assert.equal(parseTool(listRes).chats[0].id, "chat_1");

    const getRes = await client.request("tools/call", {
      name: "workbench_get_chat",
      arguments: { chatId: "chat_1" },
    });
    assert.equal(parseTool(getRes).id, "chat_1");

    const usageRes = await client.request("tools/call", {
      name: "workbench_usage_summary",
      arguments: { window: "7d" },
    });
    assert.equal(parseTool(usageRes).totalTokens, 12345);

    const quotaRes = await client.request("tools/call", {
      name: "workbench_quota_status",
      arguments: { provider: "codex" },
    });
    assert.equal(parseTool(quotaRes).provider, "codex");

    const inboxRes = await client.request("tools/call", {
      name: "workbench_inbox_list",
      arguments: { unreadOnly: true, limit: 5 },
    });
    assert.equal(parseTool(inboxRes).items.length, 1);

    const luStatusRes = await client.request("tools/call", {
      name: "workbench_locked_use_status",
      arguments: {},
    });
    assert.equal(luStatusRes.result.isError, false);
    assert.equal(parseTool(luStatusRes).autoUnlockForAgentGui, true);

    const luAcqRes = await client.request("tools/call", {
      name: "workbench_locked_use_acquire",
      arguments: { chatId: "chat_1", memberId: "m1", reason: "gui check", ttlMinutes: 5 },
    });
    assert.equal(luAcqRes.result.isError, false);
    assert.equal(parseTool(luAcqRes).leaseId, "agent_gui:chat_1:m1");

    const luRelRes = await client.request("tools/call", {
      name: "workbench_locked_use_release",
      arguments: { chatId: "chat_1", memberId: "m1", reason: "done" },
    });
    assert.equal(luRelRes.result.isError, false);
    assert.equal(parseTool(luRelRes).relocked, true);

    // Multi-field semantic validation catches all errors upfront
    const invalidSend = await client.request("tools/call", {
      name: "workbench_send_message",
      arguments: { chatId: "  ", text: "   ", delivery: "fast", bogus: 1 },
    });
    assert.equal(invalidSend.result.isError, true);
    const errPayload = parseTool(invalidSend);
    assert.equal(errPayload.checkedByTheApp, true);
    assert.ok(errPayload.errors.length >= 4);

    // Idempotent send_message with requestId + delivery: steer
    const send1 = await client.request("tools/call", {
      name: "workbench_send_message",
      arguments: { chatId: "chat_1", text: "Ship it", requestId: "mcp_req_1", delivery: "steer" },
    });
    assert.equal(send1.result.isError, false);
    assert.equal(parseTool(send1).duplicate, false);
    assert.equal(parseTool(send1).receipt.state, "delivered");
    assert.equal(sentMessages.length, 1);

    // Replay same requestId + payload -> duplicate, handler NOT invoked twice
    const send2 = await client.request("tools/call", {
      name: "workbench_send_message",
      arguments: { chatId: "chat_1", text: "Ship it", requestId: "mcp_req_1", delivery: "steer" },
    });
    assert.equal(send2.result.isError, false);
    assert.equal(parseTool(send2).duplicate, true);
    assert.equal(sentMessages.length, 1);

    // Replay same requestId with different payload -> REQUEST_ID_CONFLICT
    const sendConflict = await client.request("tools/call", {
      name: "workbench_send_message",
      arguments: { chatId: "chat_1", text: "Changed!", requestId: "mcp_req_1", delivery: "steer" },
    });
    assert.equal(sendConflict.result.isError, true);
    assert.equal(parseTool(sendConflict).code, "REQUEST_ID_CONFLICT");

    const { stderr } = await client.close();
    assert.equal(stderr, "");
  } finally {
    await socketServer.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
