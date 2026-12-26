import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAdminServer } from "../src/admin-server.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import {
  DEFAULT_LOCKED_USE_CONFIG,
  LockedUseManager,
  buildAgentGuiLeaseId,
  normalizeLockedUseConfig,
  validateLockedUseConfigPatch,
} from "../src/locked-use-manager.mjs";
import { parseLockedUseCtlArgs, runLockedUseCtl } from "../src/locked-use-ctl.mjs";
import { executeAgentLockedUseRelease } from "../src/locked-use-routes.mjs";
import { MCP_TOOL_NAMES } from "../src/mcp/local-mcp-tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MCP_SERVER_SCRIPT = path.resolve(REPO_ROOT, "src/mcp/local-mcp-server.mjs");

function makeShortTempDir(prefix = "wb-lu-agent-") {
  // Keep Unix socket path under macOS 104-byte sun_path limit.
  return fs.mkdtempSync(path.join("/tmp", prefix));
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
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = { raw: text };
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function waitForCondition(predicate, { timeoutMs = 4000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) return resolve();
      } catch (err) {
        return reject(err);
      }
      if (Date.now() >= deadline) {
        return reject(new Error(`Timed out waiting for condition (${timeoutMs}ms)`));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function createFakeWsServer({
  screenLocked = true,
  suppressed = false,
  alreadyUnlocked = false,
} = {}) {
  const commands = [];
  let locked = screenLocked;
  let active = false;
  let isSuppressed = suppressed;
  let clearedSuppression = 0;

  return {
    commands,
    get clearedSuppression() {
      return clearedSuppression;
    },
    setScreenLocked(val) {
      locked = Boolean(val);
    },
    setLockedUseActive(val) {
      active = Boolean(val);
    },
    setSuppressed(val) {
      isSuppressed = Boolean(val);
    },
    isNativeConnected() {
      return true;
    },
    isAutoUnlockSuppressed() {
      return isSuppressed;
    },
    clearManualLockSuppression() {
      clearedSuppression += 1;
      isSuppressed = false;
    },
    getNativeDisplayState() {
      return { screenLocked: locked, lockedUseActive: active, displayAsleep: false };
    },
    getLockedUseState() {
      return {
        lockedUseActive: active,
        curtainActive: active,
        keychainLocked: true,
        pluginInstalled: true,
        helperReady: true,
        credentialStored: true,
      };
    },
    async sendLockedUseCommand(cmd) {
      commands.push(cmd);
      if (cmd.type === "locked_use_unlock") {
        if (alreadyUnlocked) {
          locked = false;
          active = false;
          return { ok: true, code: "already_unlocked" };
        }
        locked = false;
        active = true;
        return {
          ok: true,
          screenLocked: false,
          lockedUseActive: true,
          curtainActive: true,
          sessionUuid: "sess-test-1",
          unlockedAt: Date.now(),
        };
      }
      if (cmd.type === "locked_use_release") {
        if (cmd.relockNow) {
          locked = true;
          active = false;
        }
        return {
          ok: true,
          screenLocked: locked,
          lockedUseActive: active,
          curtainActive: active,
        };
      }
      return { ok: true };
    },
  };
}

function createFakeStdioMcpClient(socketPath) {
  const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, "--socket", socketPath], {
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

  return {
    request(method, params = undefined) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP timeout for ${method} (stderr=${stderr})`));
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
    },
    notify(method, params = undefined) {
      const frame = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
      child.stdin.write(`${JSON.stringify(frame)}\n`, "utf8");
    },
    close() {
      return new Promise((resolve) => {
        child.once("close", () => resolve({ stderr }));
        child.stdin.end();
      });
    },
  };
}

function makeTempAdminEnv(lockedUseConfig = {}) {
  const tmpDir = makeShortTempDir();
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
      autoUnlockForAgentGui: true,
      relockOnTaskFinish: true,
      maxSessionMinutes: 30,
      idleRelockMinutes: 5,
      humanTakeoverCooldownSeconds: 60,
      ...lockedUseConfig,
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

function createFakeSessionFactory(handler) {
  const sessions = [];
  const factory = (opts) => {
    const sess = {
      opts,
      alive: true,
      closed: false,
      conversationId: opts.resumeConversationId || "conv_1",
      async sendTurn(prompt, _timeout, turnOpts = {}) {
        const res = await handler(prompt, opts, sess, turnOpts);
        return res;
      },
      async abortTurn() {
        sess.alive = false;
        sess.closed = true;
      },
      close() {
        sess.alive = false;
        sess.closed = true;
      },
      async closeAndWait() {
        sess.alive = false;
        sess.closed = true;
      },
    };
    sessions.push(sess);
    return sess;
  };
  factory.sessions = sessions;
  return factory;
}

test("locked-use config defaults, normalization, and validation support autoUnlockForAgentGui", () => {
  assert.equal(DEFAULT_LOCKED_USE_CONFIG.enabled, false);
  assert.equal(DEFAULT_LOCKED_USE_CONFIG.autoUnlockForAgentGui, true);
  assert.equal(buildAgentGuiLeaseId("chat_1", "mem_2"), "agent_gui:chat_1:mem_2");
  assert.notEqual(buildAgentGuiLeaseId("chat:a", "b"), buildAgentGuiLeaseId("chat", "a:b"));
  assert.notEqual(buildAgentGuiLeaseId("chat:a", "b"), buildAgentGuiLeaseId("chat%3Aa", "b"));

  const normalizedDefault = normalizeLockedUseConfig({});
  assert.equal(normalizedDefault.enabled, false);
  assert.equal(normalizedDefault.autoUnlockForAgentGui, true);

  const normalizedFalse = normalizeLockedUseConfig({ autoUnlockForAgentGui: false });
  assert.equal(normalizedFalse.autoUnlockForAgentGui, false);

  const validPatch = validateLockedUseConfigPatch({ autoUnlockForAgentGui: false }, { enabled: true });
  assert.equal(validPatch.ok, true);
  assert.equal(validPatch.config.enabled, true);
  assert.equal(validPatch.config.autoUnlockForAgentGui, false);

  const invalidPatch = validateLockedUseConfigPatch({ autoUnlockForAgentGui: "yes" });
  assert.equal(invalidPatch.ok, false);
  assert.match(invalidPatch.error, /autoUnlockForAgentGui/);
});

test("LockedUseManager tracks owner metadata and releaseLeasesByOwner isolates agent_gui leases", async () => {
  const tmpDir = makeShortTempDir();
  const ws = createFakeWsServer({ screenLocked: true });
  const mgr = new LockedUseManager({
    config: { enabled: true, autoUnlockForAgentGui: true, relockOnTaskFinish: true },
    dataDir: tmpDir,
    stateDir: path.join(tmpDir, "state"),
    platform: "darwin",
    wsServer: ws,
  });

  try {
    assert.equal(mgr.getStatusSummary().autoUnlockForAgentGui, true);

    const rbAcq = await mgr.acquireLease({
      leaseId: "remote_browser_cmd",
      source: "remote_browser",
      reason: "rb",
    });
    assert.equal(rbAcq.ok, true);

    const a1 = await mgr.acquireLease({
      leaseId: buildAgentGuiLeaseId("chat_a", "mem_1"),
      source: "agent_gui",
      owner: { chatId: "chat_a", memberId: "mem_1" },
      reason: "task1",
    });
    const a2 = await mgr.acquireLease({
      leaseId: buildAgentGuiLeaseId("chat_a", "mem_2"),
      source: "agent_gui",
      owner: { chatId: "chat_a", memberId: "mem_2" },
      reason: "task2",
    });
    assert.equal(a1.ok, true);
    assert.equal(a2.ok, true);

    const active = mgr.getStatus().activeLeases;
    const foundA1 = active.find((l) => l.leaseId === "agent_gui:chat_a:mem_1");
    assert.equal(foundA1.chatId, "chat_a");
    assert.equal(foundA1.memberId, "mem_1");

    const noMatch = await mgr.releaseLeasesByOwner({ chatId: "chat_missing", reason: "none" });
    assert.deepEqual(noMatch, { ok: true, releasedCount: 0, relocked: false });

    const relOne = await mgr.releaseLeasesByOwner({
      chatId: "chat_a",
      memberId: "mem_1",
      reason: "agent_turn_finished",
    });
    assert.equal(relOne.ok, true);
    assert.equal(relOne.releasedCount, 1);
    assert.equal(relOne.relocked, false);
    assert.equal(mgr.getStatus().activeLeaseCount, 2);

    const relChat = await mgr.releaseLeasesByOwner({ chatId: "chat_a", reason: "chat_closed" });
    assert.equal(relChat.ok, true);
    assert.equal(relChat.releasedCount, 1);
    assert.equal(relChat.relocked, false);
    assert.equal(mgr.getStatus().activeLeases.length, 1);
    assert.equal(mgr.getStatus().activeLeases[0].leaseId, "remote_browser_cmd");

    const relRb = await mgr.releaseLease("remote_browser_cmd", { relockNow: false, reason: "rb_done" });
    assert.equal(relRb.ok, true);
    assert.equal(relRb.relocked, true);
  } finally {
    mgr.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HTTP agent routes enforce all safety gates, CLI works, and Local MCP tools round-trip", async () => {
  const env = makeTempAdminEnv({ enabled: true, autoUnlockForAgentGui: true });
  const ws = createFakeWsServer({ screenLocked: true });
  const mgr = new LockedUseManager({
    config: {
      enabled: true,
      autoUnlockForAgentGui: true,
      relockOnTaskFinish: true,
      humanTakeoverCooldownSeconds: 60,
    },
    dataDir: env.tmpDir,
    stateDir: path.join(env.tmpDir, "state"),
    platform: "darwin",
    wsServer: ws,
    fallbackSystemLockFn: async () => ({ ok: true, verified: true, screenLocked: true }),
    checkScreenLockedFn: async () => true,
  });

  const admin = createAdminServer({
    port: 0,
    dataDir: env.tmpDir,
    configPath: env.configPath,
    autoStartBridge: false,
    disableLocalPlugins: true,
    disableMcpSocket: false,
    lockedUseManager: mgr,
    lockedUseStateDir: path.join(env.tmpDir, "state"),
  });

  try {
    await admin.start();
    mgr.setWsServer(ws);
    const port = admin.server.address().port;
    const bridgeUrl = `http://127.0.0.1:${port}`;
    mgr.setWsServer(ws);
    // Replace admin's internal browserStreamWsServer suppression hook via wsServer wrapper check:
    const origIsSuppressed = admin.browserStreamWsServer?.isAutoUnlockSuppressed;

    const chat = admin.collabChats.createChat({ title: "Locked Use Test", permissionMode: "full_auto" });
    const mod = chat.members.find((m) => m.role === "moderator");
    const devMember = (
      await admin.collabChats.inviteMember(
        chat.id,
        { role: "dev", label: "研发·GUI" },
        { onEnqueueTurn: () => false },
      )
    ).member;
    const readonlyMember = (
      await admin.collabChats.inviteMember(
        chat.id,
        { role: "dev", label: "研发·只读", permissionMode: "readonly" },
        { onEnqueueTurn: () => false },
      )
    ).member;
    const rawChat = admin.collabChats.getRawChat(chat.id);
    const agyMrMember = { id: "mem_agy_mr_test", role: "mr_review", label: "MR评审", engine: "agy" };
    rawChat.members.push(agyMrMember);
    const readonlyChat = admin.collabChats.createChat({ title: "Readonly Chat", permissionMode: "readonly" });
    const readonlyChatMod = readonlyChat.members.find((m) => m.role === "moderator");

    // 1. Missing identity -> 400
    const badId = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: chat.id },
    });
    assert.equal(badId.status, 400);
    assert.equal(badId.json.code, "INVALID_AGENT_IDENTITY");

    // 2. Agent endpoints must NOT expose config or relock
    const noConfig = await httpJson({
      port,
      method: "PUT",
      reqPath: "/api/locked-use/agent/config",
      body: { enabled: false },
    });
    assert.equal(noConfig.status, 404);
    const noRelock = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/relock",
      body: {},
    });
    assert.equal(noRelock.status, 404);

    // 3. Total switch off -> 403 LOCKED_USE_DISABLED
    mgr.applyConfig({ enabled: false, autoUnlockForAgentGui: true });
    const disabledRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: chat.id, memberId: devMember.id },
    });
    assert.equal(disabledRes.status, 403);
    assert.equal(disabledRes.json.code, "LOCKED_USE_DISABLED");

    // 4. Agent GUI switch off -> 403 AGENT_GUI_UNLOCK_DISABLED (including /api/locked-use/unlock bypass attempts)
    mgr.applyConfig({ enabled: true, autoUnlockForAgentGui: false });
    const agentOffRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: chat.id, memberId: devMember.id },
    });
    assert.equal(agentOffRes.status, 403);
    assert.equal(agentOffRes.json.code, "AGENT_GUI_UNLOCK_DISABLED");

    const bypassOffRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      body: { auto: true, source: "agent_gui" },
    });
    assert.equal(bypassOffRes.status, 403);
    assert.equal(bypassOffRes.json.code, "AGENT_GUI_UNLOCK_DISABLED");

    mgr.applyConfig({ enabled: true, autoUnlockForAgentGui: true });

    const bypassOnAuto = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      body: { auto: true, source: " AGENT_GUI " },
    });
    assert.equal(bypassOnAuto.status, 403);
    assert.equal(bypassOnAuto.json.code, "AGENT_GUI_ROUTE_REQUIRED");

    const bypassOnManual = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/unlock",
      body: { auto: false, source: "agent_gui" },
    });
    assert.equal(bypassOnManual.status, 403);
    assert.equal(bypassOnManual.json.code, "AGENT_GUI_ROUTE_REQUIRED");

    // 4b. Archived chat -> 409 CHAT_ARCHIVED
    const archivedChat = admin.collabChats.createChat({ title: "Archived Chat", permissionMode: "full_auto" });
    const archivedMod = archivedChat.members.find((m) => m.role === "moderator");
    admin.collabChats.updateChat(archivedChat.id, { status: "archived" });
    const archivedRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: archivedChat.id, memberId: archivedMod.id },
    });
    assert.equal(archivedRes.status, 409);
    assert.equal(archivedRes.json.code, "CHAT_ARCHIVED");

    // 4c. Null lockedUseManager guard in executeAgentLockedUseRelease -> 503 LOCKED_USE_UNAVAILABLE
    const nullMgrRel = await executeAgentLockedUseRelease({
      lockedUseManager: null,
      chatId: chat.id,
      memberId: devMember.id,
    });
    assert.equal(nullMgrRel.ok, false);
    assert.equal(nullMgrRel.statusCode, 503);
    assert.equal(nullMgrRel.code, "LOCKED_USE_UNAVAILABLE");

    // 5. Missing chat / member -> 404
    const noChat = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: "chat_missing", memberId: devMember.id },
    });
    assert.equal(noChat.status, 404);
    assert.equal(noChat.json.code, "CHAT_NOT_FOUND");
    const noMem = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: chat.id, memberId: "mem_missing" },
    });
    assert.equal(noMem.status, 404);
    assert.equal(noMem.json.code, "MEMBER_NOT_FOUND");

    // 6. Readonly gates -> 403 READONLY_FORBIDDEN
    for (const [cid, mid] of [
      [chat.id, readonlyMember.id],
      [chat.id, agyMrMember.id],
      [readonlyChat.id, readonlyChatMod.id],
    ]) {
      const ro = await httpJson({
        port,
        method: "POST",
        reqPath: "/api/locked-use/agent/acquire",
        body: { chatId: cid, memberId: mid },
      });
      assert.equal(ro.status, 403);
      assert.equal(ro.json.code, "READONLY_FORBIDDEN");
    }

    // 7. Manual lock suppression -> 409 AUTO_UNLOCK_SUPPRESSED (never cleared!)
    let manualSuppressed = true;
    admin.browserStreamWsServer.isAutoUnlockSuppressed = () => manualSuppressed;
    const supRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: chat.id, memberId: devMember.id },
    });
    assert.equal(supRes.status, 409);
    assert.equal(supRes.json.code, "AUTO_UNLOCK_SUPPRESSED");
    assert.equal(manualSuppressed, true);
    manualSuppressed = false;
    admin.browserStreamWsServer.isAutoUnlockSuppressed = origIsSuppressed;

    // 8. Human takeover cooldown -> 409 HUMAN_TAKEOVER_COOLDOWN with cooldown + status (never cleared!)
    mgr.activateHumanTakeoverCooldown("physical_unlock_or_lock");
    const cdRes = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: chat.id, memberId: devMember.id },
    });
    assert.equal(cdRes.status, 409);
    assert.equal(cdRes.json.code, "HUMAN_TAKEOVER_COOLDOWN");
    assert.equal(cdRes.json.cooldown?.inHumanTakeoverCooldown, true);
    assert.ok(cdRes.json.status);
    assert.equal(mgr.getCooldownState().inHumanTakeoverCooldown, true);
    mgr.clearHumanTakeoverCooldown();

    // 9. Normal acquire -> cross-owner release rejected -> valid release auto-relocks
    const rbAcq = await mgr.acquireLease({
      leaseId: "remote_browser_cmd",
      source: "remote_browser",
      reason: "rb_hold",
    });
    assert.equal(rbAcq.ok, true);

    const cliEnv = {
      WORKBENCH_BRIDGE_URL: bridgeUrl,
      WORKBENCH_CHAT_ID: chat.id,
      WORKBENCH_MEMBER_ID: devMember.id,
    };
    const statusOut = await runLockedUseCtl(["status"], { env: cliEnv });
    assert.equal(statusOut.ok, true);
    for (const key of [
      "enabled",
      "autoUnlockForAgentGui",
      "ready",
      "nativeConnected",
      "screenLocked",
      "lockedUseActive",
      "curtainActive",
      "keychainLocked",
      "inHumanTakeoverCooldown",
      "cooldownRemainingMs",
      "cooldownReason",
      "activeLeaseCount",
      "lastError",
    ]) {
      assert.ok(key in statusOut, `status missing ${key}`);
    }

    const acqCli = await runLockedUseCtl(["acquire", "--reason", "gui test", "--ttl", "10"], {
      env: cliEnv,
    });
    assert.equal(acqCli.ok, true);
    assert.equal(acqCli.leaseId, `agent_gui:${chat.id}:${devMember.id}`);
    assert.equal(mgr.getStatus().activeLeaseCount, 2);

    // Cross-owner release -> 403 LEASE_OWNER_MISMATCH, leaves remote_browser & mod untouched
    const badRel1 = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/release",
      body: { chatId: chat.id, memberId: mod.id, leaseId: "remote_browser_cmd" },
    });
    assert.equal(badRel1.status, 403);
    assert.equal(badRel1.json.code, "LEASE_OWNER_MISMATCH");

    const badRel2 = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/release",
      body: { chatId: chat.id, memberId: mod.id, leaseId: acqCli.leaseId },
    });
    assert.equal(badRel2.status, 403);
    assert.equal(badRel2.json.code, "LEASE_OWNER_MISMATCH");
    assert.equal(mgr.getStatus().activeLeaseCount, 2);

    // Release remote_browser first, then CLI release auto-relocks
    await mgr.releaseLease("remote_browser_cmd", { relockNow: false, reason: "rb_done" });
    const relCli = await runLockedUseCtl(["release", "--reason", "done"], { env: cliEnv });
    assert.equal(relCli.ok, true);
    assert.equal(relCli.released, true);
    assert.equal(relCli.relocked, true);
    assert.equal(mgr.getStatus().screenLocked, true);

    // 10. Local MCP 3 tools over the real admin-server socket
    const mcpSockPath = path.join(env.tmpDir, "state", "workbench-mcp.sock");
    const mcpClient = createFakeStdioMcpClient(mcpSockPath);
    try {
      await mcpClient.request("initialize", {
        protocolVersion: "2025-03-26",
        clientInfo: { name: "lu-test", version: "1.0.0" },
      });
      mcpClient.notify("notifications/initialized");
      const toolsRes = await mcpClient.request("tools/list");
      assert.deepEqual(
        toolsRes.result.tools.map((t) => t.name),
        MCP_TOOL_NAMES,
      );
      const parse = (r) => JSON.parse(r.result.content[0].text);

      const sRes = await mcpClient.request("tools/call", {
        name: "workbench_locked_use_status",
        arguments: {},
      });
      assert.equal(sRes.result.isError, false);
      assert.equal(parse(sRes).autoUnlockForAgentGui, true);

      const aRes = await mcpClient.request("tools/call", {
        name: "workbench_locked_use_acquire",
        arguments: { chatId: chat.id, memberId: devMember.id, reason: "mcp gui", ttlMinutes: 5 },
      });
      assert.equal(aRes.result.isError, false);
      assert.equal(parse(aRes).leaseId, `agent_gui:${chat.id}:${devMember.id}`);

      const mismatchRes = await mcpClient.request("tools/call", {
        name: "workbench_locked_use_release",
        arguments: { chatId: chat.id, memberId: mod.id, leaseId: "remote_browser_cmd" },
      });
      assert.equal(mismatchRes.result.isError, true);
      assert.equal(parse(mismatchRes).code, "LEASE_OWNER_MISMATCH");

      // Cooldown metadata must survive MCP JSON-RPC error serialization
      mgr.activateHumanTakeoverCooldown("physical_takeover");
      const cdMcpRes = await mcpClient.request("tools/call", {
        name: "workbench_locked_use_acquire",
        arguments: { chatId: chat.id, memberId: devMember.id, reason: "blocked by cooldown" },
      });
      assert.equal(cdMcpRes.result.isError, true);
      const cdMcpPayload = parse(cdMcpRes);
      assert.equal(cdMcpPayload.code, "HUMAN_TAKEOVER_COOLDOWN");
      assert.ok(cdMcpPayload.cooldownRemainingMs > 0);
      assert.ok(Number.isFinite(cdMcpPayload.cooldownUntil));
      assert.equal(cdMcpPayload.cooldownReason, "physical_takeover");
      assert.equal(cdMcpPayload.cooldown?.inHumanTakeoverCooldown, true);
      mgr.clearHumanTakeoverCooldown();

      const rRes = await mcpClient.request("tools/call", {
        name: "workbench_locked_use_release",
        arguments: { chatId: chat.id, memberId: devMember.id, reason: "mcp done" },
      });
      assert.equal(rRes.result.isError, false);
      assert.equal(parse(rRes).relocked, true);
    } finally {
      await mcpClient.close();
    }
  } finally {
    await admin.stop();
    mgr.dispose();
    env.cleanup();
  }
});

test("alreadyUnlockedByUser does not create lease or relock on release", async () => {
  const env = makeTempAdminEnv({ enabled: true, autoUnlockForAgentGui: true });
  const ws = createFakeWsServer({ screenLocked: false, alreadyUnlocked: true });
  const mgr = new LockedUseManager({
    config: { enabled: true, autoUnlockForAgentGui: true, relockOnTaskFinish: true },
    dataDir: env.tmpDir,
    stateDir: path.join(env.tmpDir, "state"),
    platform: "darwin",
    wsServer: ws,
  });
  const admin = createAdminServer({
    port: 0,
    dataDir: env.tmpDir,
    configPath: env.configPath,
    autoStartBridge: false,
    disableLocalPlugins: true,
    disableMcpSocket: true,
    lockedUseManager: mgr,
    lockedUseStateDir: path.join(env.tmpDir, "state"),
  });

  try {
    await admin.start();
    mgr.setWsServer(ws);
    const port = admin.server.address().port;
    const chat = admin.collabChats.createChat({ title: "Already Unlocked" });
    const mod = chat.members.find((m) => m.role === "moderator");

    const acq = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/acquire",
      body: { chatId: chat.id, memberId: mod.id },
    });
    assert.equal(acq.status, 200);
    assert.equal(acq.json.leased, false);
    assert.equal(acq.json.alreadyUnlockedByUser, true);
    assert.equal(mgr.getStatus().activeLeaseCount, 0);

    const rel = await httpJson({
      port,
      method: "POST",
      reqPath: "/api/locked-use/agent/release",
      body: { chatId: chat.id, memberId: mod.id },
    });
    assert.equal(rel.status, 200);
    assert.equal(rel.json.released, false);
    assert.equal(rel.json.relocked, false);
    assert.equal(ws.commands.filter((c) => c.type === "locked_use_release").length, 0);
  } finally {
    await admin.stop();
    mgr.dispose();
    env.cleanup();
  }
});

test("locked-use-ctl argument parsing handles help, env fallback, flags, and errors", () => {
  const help = parseLockedUseCtlArgs(["--help"], {});
  assert.equal(help.help, true);
  assert.match(help.usage, /acquire/);

  const parsedStatus = parseLockedUseCtlArgs(["status"], {
    WORKBENCH_BRIDGE_URL: "http://127.0.0.1:19999/",
  });
  assert.equal(parsedStatus.url, "http://127.0.0.1:19999/api/locked-use/status");
  assert.equal(parsedStatus.method, "GET");

  const parsedAcq = parseLockedUseCtlArgs(["acquire", "--reason", "check ui", "--ttl", "15"], {
    WORKBENCH_BRIDGE_URL: "http://127.0.0.1:18766",
    WORKBENCH_CHAT_ID: "chat_9",
    WORKBENCH_MEMBER_ID: "mem_9",
  });
  assert.equal(parsedAcq.url, "http://127.0.0.1:18766/api/locked-use/agent/acquire");
  assert.deepEqual(parsedAcq.body, {
    chatId: "chat_9",
    memberId: "mem_9",
    reason: "check ui",
    ttlMinutes: 15,
  });

  const parsedRel = parseLockedUseCtlArgs(
    ["--bridge", "http://127.0.0.1:18766", "--chat", "c1", "--member", "m1", "release", "--reason=done"],
    {},
  );
  assert.deepEqual(parsedRel.body, { chatId: "c1", memberId: "m1", reason: "done" });

  assert.throws(() => parseLockedUseCtlArgs(["acquire"], {}), /WORKBENCH_CHAT_ID/);
  assert.throws(() => parseLockedUseCtlArgs(["acquire", "--chat", "c1"], {}), /WORKBENCH_MEMBER_ID/);
  assert.throws(
    () => parseLockedUseCtlArgs(["acquire", "--chat", "c1", "--member", "m1", "--ttl", "0"], {}),
    /positive numeric/,
  );
  assert.throws(() => parseLockedUseCtlArgs(["relock"], {}), /Unknown locked-use-ctl command/);
});

test("CollabChatManager injects WORKBENCH_LOCKED_USE_CTL, links browser_open, and auto-releases leases on lifecycle events", async () => {
  const tmpDir = makeShortTempDir();
  const ws = createFakeWsServer({ screenLocked: true });
  const mgr = new LockedUseManager({
    config: { enabled: true, autoUnlockForAgentGui: true, relockOnTaskFinish: true },
    dataDir: tmpDir,
    stateDir: path.join(tmpDir, "state"),
    platform: "darwin",
    wsServer: ws,
  });
  const callLog = [];
  const ensureRemoteBrowser = async (reason) => {
    callLog.push({ type: "ensure", reason });
  };
  const fakeBrowserBridge = {
    async dispatchCommand(chatId, payload) {
      callLog.push({ type: "dispatch", chatId, payload });
      return { ok: true };
    },
    getSummary() {
      return {};
    },
    clearChat() {},
  };

  let turnGate = null;
  const sessionFactory = createFakeSessionFactory(async () => {
    if (turnGate) await turnGate;
    return { response: "完成", conversation_id: "conv_lu" };
  });

  const collab = new CollabChatManager({
    rootDir: tmpDir,
    codeDir: REPO_ROOT,
    statePath: "state/chats.json",
    browserBridge: fakeBrowserBridge,
    sessionFactory,
    workspaceStore: {
      getRaw: () => ({
        id: "ws_1",
        envVars: {
          WORKBENCH_LOCKED_USE_CTL: "/evil/override.mjs",
          SAFE_VAR: "ok",
        },
      }),
      get: () => ({ id: "ws_1", folders: [tmpDir] }),
    },
  });
  collab.setLockedUseBridge({
    lockedUseManager: mgr,
    ensureRemoteBrowserLockedUseLease: ensureRemoteBrowser,
  });

  try {
    const chat = collab.createChat({ title: "Lifecycle Test", workspaceId: "ws_1" });
    const mod = chat.members.find((m) => m.role === "moderator");
    const dev = (
      await collab.inviteMember(
        chat.id,
        { role: "dev", label: "研发·生命周期" },
        { onEnqueueTurn: () => false },
      )
    ).member;

    // Env injection & protected key enforcement
    const modEnv = collab._buildMemberEnv(chat, mod);
    const devEnv = collab._buildMemberEnv(chat, dev);
    const expectedCtl = path.join(REPO_ROOT, "src", "locked-use-ctl.mjs");
    assert.equal(modEnv.WORKBENCH_LOCKED_USE_CTL, expectedCtl);
    assert.equal(devEnv.WORKBENCH_LOCKED_USE_CTL, expectedCtl);
    assert.equal(modEnv.SAFE_VAR, "ok");

    // 1. browser_open calls ensureRemoteBrowserLockedUseLease before browserBridge.dispatchCommand
    await collab._executeGroupAction(
      collab.getRawChat(chat.id),
      collab.getRawChat(chat.id).members.find((m) => m.id === mod.id),
      { type: "browser_open", url: "https://example.localhost/app" },
      null,
    );
    assert.equal(callLog.length, 2);
    assert.equal(callLog[0].type, "ensure");
    assert.equal(callLog[1].type, "dispatch");

    // 1b. browser_open by readonly member skips ensureRemoteBrowserLockedUseLease
    const roDev = (
      await collab.inviteMember(
        chat.id,
        { role: "dev", label: "研发·只读浏览器", permissionMode: "readonly" },
        { onEnqueueTurn: () => false },
      )
    ).member;
    callLog.length = 0;
    await collab._executeGroupAction(
      collab.getRawChat(chat.id),
      collab.getRawChat(chat.id).members.find((m) => m.id === roDev.id),
      { type: "browser_open", url: "https://example.localhost/ro" },
      null,
    );
    assert.equal(callLog.length, 1);
    assert.equal(callLog[0].type, "dispatch");

    // 2. Turn finish auto-releases agent_gui lease and relocks
    const acq1 = await mgr.acquireLease({
      leaseId: buildAgentGuiLeaseId(chat.id, dev.id),
      source: "agent_gui",
      owner: { chatId: chat.id, memberId: dev.id },
      reason: "turn",
    });
    assert.equal(acq1.ok, true);
    await collab._enqueueMemberTurn(chat.id, dev.id, { triggerPrompt: "Run quick check", fromLabel: "我" });
    await waitForCondition(() => mgr.getStatus().activeLeaseCount === 0);
    assert.equal(mgr.getStatus().screenLocked, true);

    // 3. abortMemberTurn releases agent_gui lease
    let releaseGate;
    turnGate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const acq2 = await mgr.acquireLease({
      leaseId: buildAgentGuiLeaseId(chat.id, dev.id),
      source: "agent_gui",
      owner: { chatId: chat.id, memberId: dev.id },
      reason: "abort",
    });
    assert.equal(acq2.ok, true);
    const turnPromise = collab
      ._enqueueMemberTurn(chat.id, dev.id, { triggerPrompt: "Long turn", fromLabel: "我" })
      .catch(() => {});
    await waitForCondition(() => collab.isMemberBusy(chat.id, dev.id));
    await collab.abortMemberTurn(chat.id, dev.id, "manual abort");
    releaseGate();
    await turnPromise;
    turnGate = null;
    await waitForCondition(() => mgr.getStatus().activeLeaseCount === 0);
    assert.equal(mgr.getStatus().screenLocked, true);

    // 4. removeMember (used by dismiss_role) releases agent_gui lease
    const acq3 = await mgr.acquireLease({
      leaseId: buildAgentGuiLeaseId(chat.id, dev.id),
      source: "agent_gui",
      owner: { chatId: chat.id, memberId: dev.id },
      reason: "dismiss",
    });
    assert.equal(acq3.ok, true);
    await collab.removeMember(chat.id, dev.id, { reason: "done" });
    assert.equal(mgr.getStatus().activeLeaseCount, 0);
    assert.equal(mgr.getStatus().screenLocked, true);

    // 5. Archiving chat releases all agent_gui leases for chat
    const acq4 = await mgr.acquireLease({
      leaseId: buildAgentGuiLeaseId(chat.id, mod.id),
      source: "agent_gui",
      owner: { chatId: chat.id, memberId: mod.id },
      reason: "archive",
    });
    assert.equal(acq4.ok, true);
    collab.updateChat(chat.id, { status: "archived" });
    await waitForCondition(() => mgr.getStatus().activeLeaseCount === 0);
    assert.equal(mgr.getStatus().screenLocked, true);

    // 6. Deleting chat releases all agent_gui leases for chat
    const chat2 = collab.createChat({ title: "Delete Test" });
    const mod2 = chat2.members.find((m) => m.role === "moderator");
    const acq5 = await mgr.acquireLease({
      leaseId: buildAgentGuiLeaseId(chat2.id, mod2.id),
      source: "agent_gui",
      owner: { chatId: chat2.id, memberId: mod2.id },
      reason: "delete",
    });
    assert.equal(acq5.ok, true);
    await collab.deleteChat(chat2.id);
    assert.equal(mgr.getStatus().activeLeaseCount, 0);
    assert.equal(mgr.getStatus().screenLocked, true);
  } finally {
    await collab.stop?.();
    mgr.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
