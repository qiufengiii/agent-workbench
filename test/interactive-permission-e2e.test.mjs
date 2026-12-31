import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { CollabChatManager, buildAgyArgs } from "../src/collab-chat-manager.mjs";
import { createCollabAgySession } from "../src/collab/permission-wiring.mjs";
import { ProviderRegistry, createProviderSessionFactories } from "../src/provider-adapter.mjs";
import { AgyAcpSession } from "../src/runtime/agy-acp-session.mjs";
import { AgyStreamSession } from "../src/agy-pool.mjs";

function makeTempDir(prefix = "wb-int-perm-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(fn, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

function createMockSpawn(handler) {
  const spawns = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    const sentMessages = [];
    let closed = false;
    const finishExit = (code = 0) => {
      if (closed) return;
      closed = true;
      child.exitCode = code;
      child.stdout.end();
      child.stderr.end();
      queueMicrotask(() => child.emit("close", code));
    };
    const send = (obj) => {
      if (!closed) child.stdout.write(`${JSON.stringify(obj)}\n`);
    };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        sentMessages.push(msg);
        handler({ msg, send, child, finishExit, sentMessages, bin, args, opts });
      }
    });
    child.stdin.on("finish", () => {
      setImmediate(() => { if (!closed && child.exitCode === null) finishExit(0); });
    });
    child.kill = () => { finishExit(0); return true; };
    spawns.push({ bin, args, opts, child, send, finishExit, sentMessages });
    queueMicrotask(() => { if (!closed) child.emit("spawn"); });
    return child;
  };
  return { spawnFn, spawns };
}

function replyAcpHandshake(msg, send, sessionId = "sess_e2e_1") {
  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }); return true; }
  if (msg.method === "session/new") { send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } }); return true; }
  if (msg.method === "session/set_model" || msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return true;
  }
  return false;
}

function setupAcpManager(t, rootDir, permissionMode, spawnFn, { extraMgrOpts = {} } = {}) {
  const events = [];
  const mgr = new CollabChatManager({
    rootDir,
    sessionFactory: (opts) => createCollabAgySession({ ...opts, buildAgyArgs, spawnFn, agyBin: "agy" }),
    ...extraMgrOpts,
  });
  t.after(() => mgr.stop());
  mgr.onEvent((ev) => events.push({ type: ev.type, ev }));
  const chat = mgr.createChat({ title: `perm-${permissionMode}`, defaultCwd: rootDir, permissionMode });
  const mod = chat.members.find((m) => m.role === "moderator");
  return { mgr, chat, mod, events };
}

test("E2E safe_auto: agy ACP request_permission -> UI decidePermission(allow_once) -> completes turn", async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const permOutcomes = [];
  let promptId = null;
  const { spawnFn } = createMockSpawn(({ msg, send }) => {
    if (replyAcpHandshake(msg, send, "sess_allow_once")) return;
    if (msg.method === "session/prompt") {
      promptId = msg.id;
      send({
        jsonrpc: "2.0", id: 201, method: "session/request_permission",
        params: {
          sessionId: "sess_allow_once",
          toolCall: { toolCallId: "tc_1", name: "run_command", rawInput: { CommandLine: `cd ${rootDir} && node --check a.js` } },
          options: [{ optionId: "allow_once_id", kind: "allow_once" }, { optionId: "reject_once_id", kind: "reject_once" }],
        },
      });
      return;
    }
    if (msg.id === 201) {
      permOutcomes.push(msg.result);
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_allow_once", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Syntax OK" } } } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
  });

  const { mgr, chat, mod, events } = setupAcpManager(t, rootDir, "safe_auto", spawnFn);
  const turnPromise = mgr.sendOwnerMessage(chat.id, "Check syntax");

  const opened = await waitFor(() => mgr.getPermissionState(chat.id).pending.length === 1);
  assert.equal(opened, true);
  const pendingReq = mgr.getPermissionState(chat.id).pending[0];
  const rt = mgr._runtimes.get(mgr._runtimeKey(chat.id, mod.id));
  assert.equal(rt.waitingForApproval, true);
  assert.equal(events.some((e) => e.type === "permission_requested" && e.ev.reqId === pendingReq.id), true);

  mgr.decidePermission(chat.id, pendingReq.id, { decision: "allow_once" });
  await turnPromise;

  assert.deepEqual(permOutcomes, [{ outcome: { outcome: "selected", optionId: "allow_once_id" } }]);
  assert.equal(rt.waitingForApproval, false);
  const updated = mgr.formatChat(chat.id);
  assert.equal(updated.timeline.some((m) => m.kind === "member" && m.text.includes("Syntax OK")), true);
});

test("E2E safe_auto: allow_session auto-allows safe workspace cmd, still asks for high-risk & outside write", async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const stepResults = [];
  let promptId = null;

  const { spawnFn } = createMockSpawn(({ msg, send }) => {
    if (replyAcpHandshake(msg, send, "sess_allow_session")) return;
    if (msg.method === "session/prompt") {
      promptId = msg.id;
      send({
        jsonrpc: "2.0", id: 301, method: "session/request_permission",
        params: {
          sessionId: "sess_allow_session",
          toolCall: { toolCallId: "t1", name: "run_command", rawInput: { CommandLine: `cd ${rootDir} && node --check a.js` } },
          options: [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }],
        },
      });
      return;
    }
    if (msg.id === 301) {
      stepResults.push({ id: 301, outcome: msg.result.outcome.optionId });
      send({
        jsonrpc: "2.0", id: 302, method: "session/request_permission",
        params: {
          sessionId: "sess_allow_session",
          toolCall: { toolCallId: "t2", name: "run_command", rawInput: { CommandLine: "npm test" } },
          options: [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }],
        },
      });
      return;
    }
    if (msg.id === 302) {
      stepResults.push({ id: 302, outcome: msg.result.outcome.optionId });
      send({
        jsonrpc: "2.0", id: 303, method: "session/request_permission",
        params: {
          sessionId: "sess_allow_session",
          toolCall: { toolCallId: "t3", name: "run_command", rawInput: { CommandLine: "rm -rf /tmp/x" } },
          options: [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }],
        },
      });
      return;
    }
    if (msg.id === 303) {
      stepResults.push({ id: 303, outcome: msg.result.outcome.optionId });
      send({
        jsonrpc: "2.0", id: 304, method: "session/request_permission",
        params: {
          sessionId: "sess_allow_session",
          toolCall: { toolCallId: "t4", name: "write_file", rawInput: { Path: "/etc/hosts", Content: "bad" } },
          options: [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }],
        },
      });
      return;
    }
    if (msg.id === 304) {
      stepResults.push({ id: 304, outcome: msg.result.outcome.optionId });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_allow_session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All checks handled" } } } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
  });

  const { mgr, chat, events } = setupAcpManager(t, rootDir, "safe_auto", spawnFn);
  const turnPromise = mgr.sendOwnerMessage(chat.id, "Run suite");

  // 1st cmd -> popup -> allow_session
  assert.equal(await waitFor(() => mgr.getPermissionState(chat.id).pending.length === 1), true);
  const r1 = mgr.getPermissionState(chat.id).pending[0];
  mgr.decidePermission(chat.id, r1.id, { decision: "allow_session" });

  // 2nd safe workspace cmd (npm test) must auto-allow WITHOUT popup; next popup must be rm -rf /tmp/x
  assert.equal(await waitFor(() => mgr.getPermissionState(chat.id).pending.some((p) => p.command === "rm -rf /tmp/x")), true);
  assert.equal(events.filter((e) => e.type === "permission_requested" && e.ev.command === "npm test").length, 0);
  const r3 = mgr.getPermissionState(chat.id).pending[0];
  mgr.decidePermission(chat.id, r3.id, { decision: "deny" });

  // Outside-workspace write (/etc/hosts) must STILL pop up
  assert.equal(await waitFor(() => mgr.getPermissionState(chat.id).pending.some((p) => p.targetPath === "/etc/hosts")), true);
  const r4 = mgr.getPermissionState(chat.id).pending[0];
  mgr.decidePermission(chat.id, r4.id, { decision: "deny" });

  await turnPromise;
  assert.deepEqual(stepResults, [
    { id: 301, outcome: "a" },
    { id: 302, outcome: "a" },
    { id: 303, outcome: "r" },
    { id: 304, outcome: "r" },
  ]);
});

test("E2E mode switch to full_auto auto-approves pending approval; abortMemberTurn cancels pending approval", async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  // Part A: setPermissionMode -> full_auto
  let modeOutcome = null;
  let promptIdA = null;
  const { spawnFn: spawnA } = createMockSpawn(({ msg, send }) => {
    if (replyAcpHandshake(msg, send, "sess_mode_switch")) return;
    if (msg.method === "session/prompt") {
      promptIdA = msg.id;
      send({
        jsonrpc: "2.0", id: 401, method: "session/request_permission",
        params: {
          sessionId: "sess_mode_switch",
          toolCall: { name: "run_command", rawInput: { CommandLine: "npm run build" } },
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        },
      });
      return;
    }
    if (msg.id === 401) {
      modeOutcome = msg.result.outcome.optionId;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_mode_switch", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Resumed via full_auto" } } } });
      send({ jsonrpc: "2.0", id: promptIdA, result: { stopReason: "end_turn" } });
    }
  });
  const envA = setupAcpManager(t, rootDir, "safe_auto", spawnA);
  const turnA = envA.mgr.sendOwnerMessage(envA.chat.id, "Build it");
  assert.equal(await waitFor(() => envA.mgr.getPermissionState(envA.chat.id).pending.length === 1), true);
  envA.mgr.setPermissionMode(envA.chat.id, "full_auto");
  await turnA;
  assert.equal(modeOutcome, "allow");
  assert.equal(envA.mgr.formatChat(envA.chat.id).timeline.some((m) => m.text.includes("Resumed via full_auto")), true);

  // Part B: abortMemberTurn while waiting for approval
  let cancelledOutcome = false;
  let cancelNotif = false;
  const { spawnFn: spawnB } = createMockSpawn(({ msg, send, finishExit }) => {
    if (replyAcpHandshake(msg, send, "sess_abort_perm")) return;
    if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0", id: 402, method: "session/request_permission",
        params: {
          sessionId: "sess_abort_perm",
          toolCall: { name: "run_command", rawInput: { CommandLine: "sleep 30" } },
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        },
      });
      return;
    }
    if (msg.id === 402 && msg.result?.outcome?.outcome === "cancelled") cancelledOutcome = true;
    if (msg.method === "session/cancel") { cancelNotif = true; finishExit(0); }
  });
  const envB = setupAcpManager(t, rootDir, "safe_auto", spawnB);
  const turnB = envB.mgr.sendOwnerMessage(envB.chat.id, "Sleep forever");
  assert.equal(await waitFor(() => envB.mgr.getPermissionState(envB.chat.id).pending.length === 1), true);

  await envB.mgr.abortMemberTurn(envB.chat.id, envB.mod.id, "用户取消");
  await turnB;
  assert.equal(envB.mgr.getPermissionState(envB.chat.id).pending.length, 0);
  assert.equal(cancelledOutcome, true);
  assert.equal(cancelNotif, true);
  const rtB = envB.mgr._runtimes.get(envB.mgr._runtimeKey(envB.chat.id, envB.mod.id));
  assert.equal(Boolean(rtB?.busy), false);
  assert.equal(Boolean(rtB?.waitingForApproval), false);
  assert.equal(envB.mgr.formatChat(envB.chat.id).members.find((m) => m.id === envB.mod.id).status, "idle");
});

test("E2E readonly: auto-allows git status and auto-denies writes/non-readonly cmds without hanging", async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const outcomes = [];
  let promptId = null;

  const { spawnFn } = createMockSpawn(({ msg, send }) => {
    if (replyAcpHandshake(msg, send, "sess_ro")) return;
    if (msg.method === "session/prompt") {
      promptId = msg.id;
      send({
        jsonrpc: "2.0", id: 501, method: "session/request_permission",
        params: { sessionId: "sess_ro", toolCall: { name: "run_command", rawInput: { CommandLine: "git status" } }, options: [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }] },
      });
      return;
    }
    if (msg.id === 501) {
      outcomes.push({ id: 501, opt: msg.result.outcome.optionId });
      send({
        jsonrpc: "2.0", id: 502, method: "session/request_permission",
        params: { sessionId: "sess_ro", toolCall: { name: "write_file", rawInput: { Path: path.join(rootDir, "hack.js"), Content: "x" } }, options: [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }] },
      });
      return;
    }
    if (msg.id === 502) {
      outcomes.push({ id: 502, opt: msg.result.outcome.optionId });
      send({
        jsonrpc: "2.0", id: 503, method: "session/request_permission",
        params: { sessionId: "sess_ro", toolCall: { name: "run_command", rawInput: { CommandLine: "npm install lodash" } }, options: [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }] },
      });
      return;
    }
    if (msg.id === 503) {
      outcomes.push({ id: 503, opt: msg.result.outcome.optionId });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_ro", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Readonly done" } } } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
  });

  const { mgr, chat, events } = setupAcpManager(t, rootDir, "readonly", spawnFn);
  await mgr.sendOwnerMessage(chat.id, "Inspect repo");
  assert.equal(events.filter((e) => e.type === "permission_requested").length, 0);
  assert.deepEqual(outcomes, [
    { id: 501, opt: "a" },
    { id: 502, opt: "r" },
    { id: 503, opt: "r" },
  ]);
});

test("E2E ACP -32002 Session not found triggers resume fallback to session/new", async (t) => {
  const rootDir = makeTempDir();
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  let resumeAttempts = 0;
  let newAttempts = 0;
  const { spawnFn } = createMockSpawn(({ msg, send }) => {
    if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === "session/resume") {
      resumeAttempts++;
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session not found" } });
    }
    if (msg.method === "session/new") {
      newAttempts++;
      return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fresh_after_32002" } });
    }
    if (msg.method === "session/set_model" || msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
      return send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
    if (msg.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_fresh_after_32002", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered cleanly" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  });

  const { mgr, chat, mod } = setupAcpManager(t, rootDir, "safe_auto", spawnFn);
  mgr._getRawChat(chat.id).members.find((m) => m.id === mod.id).conversationId = "sess_deleted_old";
  await mgr.sendOwnerMessage(chat.id, "Continue");
  assert.equal(resumeAttempts, 1);
  assert.equal(newAttempts, 1);
  assert.equal(mgr.formatChat(chat.id).members.find((m) => m.id === mod.id).conversationId, "sess_fresh_after_32002");
  assert.equal(mgr.formatChat(chat.id).timeline.some((m) => m.text.includes("Recovered cleanly")), true);
});

test("providerRegistry.run forwards onPermissionRequest for claude/codex & createProviderSessionFactories routes agy ACP", async () => {
  const registry = new ProviderRegistry();
  const seenFactorySpawn = [];
  const factories = createProviderSessionFactories({
    spawnFn: (bin, args, opts) => {
      seenFactorySpawn.push({ bin, args });
      const { spawnFn } = createMockSpawn(({ msg, send }) => {
        if (replyAcpHandshake(msg, send, "sess_f")) return;
        if (msg.event === "user") send({ event: "result", result: { status: "SUCCESS", response: "ok" } });
      });
      return spawnFn(bin, args, opts);
    },
  });
  const acpSess = factories.agy({ cwd: "/repo", permissionMode: "safe_auto", interactivePermission: true, bin: "agy" });
  assert.equal(acpSess instanceof AgyAcpSession, true);
  await acpSess.closeAndWait();

  const fullSess = factories.agy({ cwd: "/repo", permissionMode: "full_auto", interactivePermission: true, bin: "agy" });
  assert.equal(fullSess instanceof AgyStreamSession, true);
  await fullSess.closeAndWait();

  // Claude interactive permission round-trip via providerRegistry.run
  const claudeCtrlReplies = [];
  const claudeReqs = [];
  const { spawnFn: claudeSpawn } = createMockSpawn(({ msg, send }) => {
    if (msg.type === "user") {
      send({
        type: "control_request",
        request_id: "creq_1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" } },
      });
      return;
    }
    if (msg.type === "control_response") {
      claudeCtrlReplies.push(msg);
      send({ type: "assistant", message: { content: [{ type: "text", text: "Claude approved ok" }], stop_reason: "end_turn" } });
      send({ type: "result", subtype: "success", result: "Claude approved ok", session_id: "cl_1" });
    }
  });
  const claudeRes = await registry.run({
    provider: "claude",
    prompt: "test claude",
    permissionMode: "safe_auto",
    waitForInit: false,
    spawnFn: claudeSpawn,
    onPermissionRequest: async (req) => {
      claudeReqs.push(req);
      return { allowed: true, decision: "allow_once" };
    },
  });
  assert.equal(claudeRes.response, "Claude approved ok");
  assert.equal(claudeReqs.length, 1);
  assert.equal(claudeReqs[0].command, "npm test");
  assert.equal(claudeCtrlReplies[0].response.response.behavior, "allow");

  // Codex interactive permission round-trip via providerRegistry.run
  const codexReplies = [];
  const codexReqs = [];
  let codexTurnStartId = null;
  const { spawnFn: codexSpawn, spawns: codexSpawns } = createMockSpawn(({ msg, send }) => {
    if (msg.method === "initialize") return send({ id: msg.id, result: { userAgent: "mock" } });
    if (msg.method === "thread/start") return send({ id: msg.id, result: { thread: { id: "thr_1" } } });
    if (msg.method === "turn/start") {
      codexTurnStartId = msg.id;
      send({ id: codexTurnStartId, result: { turn: { id: "turn_1" } } });
      send({ id: 901, method: "item/commandExecution/requestApproval", params: { command: "node -v", cwd: "/repo" } });
      return;
    }
    if (msg.id === 901) {
      codexReplies.push(msg.result);
      send({ method: "item/agentMessage/delta", params: { delta: "Codex approved ok" } });
      send({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_1", status: "completed" } } });
    }
  });
  const codexRes = await registry.run({
    provider: "codex",
    prompt: "test codex",
    permissionMode: "safe_auto",
    transportMode: "app-server",
    spawnFn: codexSpawn,
    onPermissionRequest: async (req) => {
      codexReqs.push(req);
      return { allowed: true, decision: "allow_once" };
    },
  });
  assert.equal(codexRes.response, "Codex approved ok");
  assert.equal(codexReqs.length, 1);
  assert.equal(codexReqs[0].command, "node -v");
  assert.deepEqual(codexReplies[0], { decision: "accept" });
  const threadStartMsg = codexSpawns[0].sentMessages.find((m) => m.method === "thread/start");
  assert.equal(threadStartMsg.params.approvalPolicy, "on-request");
});
