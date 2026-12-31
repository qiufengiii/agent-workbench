import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  buildAgyAcpArgs,
  buildAcpPermissionOutcome,
  isCustomAgyStubBinary,
  mapPermissionModeToAcpMode,
  parseAcpPermissionRequest,
  parseAcpSessionUpdate,
  shouldUseAgyAcpTransport,
} from "../src/runtime/agy-acp-protocol.mjs";
import { AgyAcpSession } from "../src/runtime/agy-acp-session.mjs";

function createMockSpawn(handler) {
  const spawns = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.killedSignals = [];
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
      if (closed) return;
      child.stdout.write(`${JSON.stringify(obj)}\n`);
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
      if (opts?.__stayOpenOnStdinEnd) return;
      setImmediate(() => {
        if (!closed && child.exitCode === null) finishExit(0);
      });
    });

    child.kill = (sig = "SIGTERM") => {
      child.killedSignals.push(sig);
      finishExit(0);
      return true;
    };

    spawns.push({ bin, args, opts, child, send, finishExit, sentMessages });
    return child;
  };
  return { spawnFn, spawns };
}

function defaultHandshakeReply(msg, send, { sessionId = "sess_acp_1", configOptions = [{ id: "thought_level", category: "thought_level" }] } = {}) {
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return true;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions } });
    return true;
  }
  if (msg.method === "session/set_model" || msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return true;
  }
  return false;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("agy-acp-protocol: mapPermissionModeToAcpMode & buildAgyAcpArgs & shouldUseAgyAcpTransport", () => {
  assert.equal(mapPermissionModeToAcpMode("readonly"), "plan");
  assert.equal(mapPermissionModeToAcpMode("readonly", "", "peer_review"), "default");
  assert.equal(mapPermissionModeToAcpMode("plan", "", "peer_review"), "default");
  assert.equal(mapPermissionModeToAcpMode("plan"), "plan");
  assert.equal(mapPermissionModeToAcpMode("safe_auto"), "accept-edits");
  assert.equal(mapPermissionModeToAcpMode("safe_auto", "plan"), "plan");
  assert.equal(mapPermissionModeToAcpMode("accept-edits", "default"), "accept-edits");
  assert.equal(mapPermissionModeToAcpMode("full_auto"), "auto");
  assert.equal(mapPermissionModeToAcpMode(""), "");

  const args = buildAgyAcpArgs({
    addDirs: ["/repo/a", "/repo/a/", "/repo/b"],
    extraArgs: [
      "acp", "--no-server", "--input-format", "stream-json", "--output-format=stream-json",
      "--print-timeout", "30s", "--mode", "plan", "--model", "gemini-2.5-pro",
      "--effort", "high", "--resume", "conv_1", "-p=", "-p", "ignored",
      "--dangerously-skip-permissions", "--add-dir", "/repo/b", "--add-dir=/repo/c",
      "--disable-telemetry",
    ],
    permissionMode: "safe_auto",
    sandbox: true,
    processPerSession: true,
  });
  assert.deepEqual(args, [
    "acp",
    "--add-dir", "/repo/a",
    "--add-dir", "/repo/b",
    "--add-dir", "/repo/c",
    "--sandbox",
    "--process-per-session",
    "--disable-telemetry",
  ]);

  const fullAutoArgs = buildAgyAcpArgs({ permissionMode: "full_auto", extraArgs: ["--sandbox"] });
  assert.deepEqual(fullAutoArgs, ["acp", "--dangerously-skip-permissions", "--sandbox"]);

  assert.equal(isCustomAgyStubBinary("/tmp/mock-agy/agy"), true);
  assert.equal(isCustomAgyStubBinary("/tmp/fake-agy.mjs"), true);
  assert.equal(isCustomAgyStubBinary("/usr/local/bin/agy.sh"), true);
  assert.equal(isCustomAgyStubBinary("/usr/local/bin/my-stub"), true);
  assert.equal(isCustomAgyStubBinary("/usr/local/bin/agy-fake"), true);
  assert.equal(isCustomAgyStubBinary("agy"), false);
  assert.equal(isCustomAgyStubBinary("agy-noguidelines"), false);
  assert.equal(isCustomAgyStubBinary("agy-cli"), false);
  assert.equal(isCustomAgyStubBinary("/usr/local/bin/agy-custom"), false);
  assert.equal(isCustomAgyStubBinary("agy.exe"), false);

  assert.equal(shouldUseAgyAcpTransport({ transport: "acp", permissionMode: "full_auto", hasPermissionHandler: false }), true);
  assert.equal(shouldUseAgyAcpTransport({ transport: "stream-json", permissionMode: "safe_auto", hasPermissionHandler: true }), false);
  assert.equal(shouldUseAgyAcpTransport({ permissionMode: "safe_auto", hasPermissionHandler: true, agyBin: "agy" }), true);
  assert.equal(shouldUseAgyAcpTransport({ permissionMode: "safe_auto", hasPermissionHandler: true, agyBin: "agy-noguidelines" }), true);
  assert.equal(shouldUseAgyAcpTransport({ permissionMode: "safe_auto", hasPermissionHandler: true, agyBin: "/usr/local/bin/agy-custom" }), true);
  assert.equal(shouldUseAgyAcpTransport({ permissionMode: "readonly", hasPermissionHandler: true, agyBin: "/usr/local/bin/agy" }), true);
  assert.equal(shouldUseAgyAcpTransport({ permissionMode: "full_auto", hasPermissionHandler: true, agyBin: "agy" }), false);
  assert.equal(shouldUseAgyAcpTransport({ permissionMode: "safe_auto", hasPermissionHandler: false, agyBin: "agy" }), false);
  assert.equal(shouldUseAgyAcpTransport({ permissionMode: "safe_auto", hasPermissionHandler: true, agyBin: "/tmp/test/agy" }), false);
  assert.equal(shouldUseAgyAcpTransport({ permissionMode: "safe_auto", hasPermissionHandler: true, agyBin: "/tmp/fake-agy.mjs" }), false);
});

test("agy-acp-protocol: parseAcpPermissionRequest, buildAcpPermissionOutcome, parseAcpSessionUpdate", () => {
  const req = parseAcpPermissionRequest({
    sessionId: "s1",
    toolCall: {
      toolCallId: "tc1",
      name: "run_command",
      title: "Run rm",
      kind: "execute",
      rawInput: { CommandLine: "npm test", TargetFile: "/repo/a.js" },
    },
    options: [
      { optionId: "opt_allow", name: "Allow once", kind: "allow_once" },
      { optionId: "opt_always", name: "Always allow", kind: "allow_always" },
      { optionId: "opt_reject", name: "Reject once", kind: "reject_once" },
      { optionId: "opt_reject_all", name: "Always reject", kind: "reject_always" },
    ],
    _meta: { antigravity: { autoReview: { reason: "Needs terminal confirmation" } } },
  });
  assert.equal(req.provider, "agy");
  assert.equal(req.toolName, "run_command");
  assert.equal(req.command, "npm test");
  assert.equal(req.targetPath, "/repo/a.js");
  assert.equal(req.title, "Run rm");
  assert.equal(req.kind, "execute");
  assert.equal(req.reason, "Needs terminal confirmation");
  assert.equal(req.options.length, 4);

  assert.deepEqual(buildAcpPermissionOutcome({ allowed: true }, req.options), { outcome: { outcome: "selected", optionId: "opt_allow" } });
  assert.deepEqual(buildAcpPermissionOutcome({ decision: "allow_always" }, req.options), { outcome: { outcome: "selected", optionId: "opt_always" } });
  assert.deepEqual(buildAcpPermissionOutcome({ allowed: false }, req.options), { outcome: { outcome: "selected", optionId: "opt_reject" } });
  assert.deepEqual(buildAcpPermissionOutcome({ decision: "reject_always" }, req.options), { outcome: { outcome: "selected", optionId: "opt_reject_all" } });
  assert.deepEqual(buildAcpPermissionOutcome({ optionId: "opt_always" }, req.options), { outcome: { outcome: "selected", optionId: "opt_always" } });
  assert.deepEqual(buildAcpPermissionOutcome({ cancelled: true }, req.options), { outcome: { outcome: "cancelled" } });
  assert.deepEqual(buildAcpPermissionOutcome({ allowed: true }, []), { outcome: { outcome: "selected", optionId: "allow" } });
  assert.deepEqual(buildAcpPermissionOutcome({ allowed: false }, []), { outcome: { outcome: "selected", optionId: "deny" } });

  const msg = parseAcpSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
  assert.equal(msg.type, "agent_message_chunk");
  assert.equal(msg.textDelta, "hi");

  const thought = parseAcpSessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });
  assert.equal(thought.thinkingDelta, "hmm");

  const tc = parseAcpSessionUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "t1",
    name: "edit_file",
    status: "in_progress",
    rawInput: { Path: "/repo/x.mjs" },
  });
  assert.equal(tc.toolCall.state, "ACTIVE");
  assert.equal(tc.toolCall.toolName, "edit_file");

  const plan = parseAcpSessionUpdate({
    sessionUpdate: "plan",
    entries: [{ content: "Step A", status: "in_progress" }, { content: "Step B", status: "completed" }],
  });
  assert.deepEqual(plan.planSteps, [
    { title: "Step A", status: "active" },
    { title: "Step B", status: "done" },
  ]);

  const usage = parseAcpSessionUpdate({ sessionUpdate: "usage_update", used: 12000, size: 200000 });
  assert.equal(usage.usage.used, 12000);
  assert.equal(usage.usage.size, 200000);
});

test("AgyAcpSession: handshake, set_model, thought_level, set_mode, duck-typing & multi-turn streaming", async () => {
  const seenConvIds = [];
  let promptNum = 0;
  const { spawnFn, spawns } = createMockSpawn(({ msg, send }) => {
    if (defaultHandshakeReply(msg, send, { sessionId: "sess_multi" })) return;
    if (msg.method === "session/prompt") {
      promptNum++;
      const sid = msg.params.sessionId;
      if (promptNum === 1) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan it" } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Part 1" } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_1", name: "edit_file", status: "in_progress", rawInput: { Path: "/repo/a.mjs" } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", status: "completed", content: [{ type: "diff", path: "/repo/a.mjs", oldText: "const a = 1;", newText: "const a = 2;\nconst b = 3;" }] } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", entries: [{ content: "Edit file", status: "completed" }] } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 4200, size: 100000 } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Part 2" } } } });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
            _meta: { antigravity: { turnUsage: { inputTokens: 250, outputTokens: 50, thoughtTokens: 15, totalTokens: 315 } } },
          },
        });
      } else {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 2 ok" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 } } });
      }
    }
  });

  const session = new AgyAcpSession({
    cwd: "/repo",
    model: "gemini-2.5-pro",
    effort: "high",
    permissionMode: "safe_auto",
    onConversationId: (id) => seenConvIds.push(id),
    spawnFn,
  });

  assert.equal(session.provider, "agy");
  assert.equal(session.transport, "acp");
  assert.equal(session.waitingForApproval, false);
  assert.equal(session._closedByCaller, false);
  assert.equal(session.used, false);
  assert.equal(session.hasPendingTurn, false);

  const t1Progress = [];
  const p1 = session.sendTurn("First prompt", 5000, { onProgress: (e) => t1Progress.push(e) });
  // hasPendingTurn must stay true while awaiting readyPromise
  assert.equal(session.hasPendingTurn, true);

  const res1 = await p1;
  assert.equal(session.ready, true);
  assert.equal(session.used, true);
  assert.equal(session.turnCount, 1);
  assert.deepEqual(seenConvIds, ["sess_multi"]);
  assert.equal(res1.conversation_id, "sess_multi");
  assert.equal(res1.response, "Part 1\n\nPart 2");
  assert.equal(res1._meta.status, "SUCCESS");
  assert.equal(res1._meta.transport, "acp");
  assert.deepEqual(res1.planSteps, [{ title: "Edit file", status: "done" }]);
  assert.equal(res1.workLog.some((w) => w.kind === "thinking" && w.text.includes("plan it")), true);
  const editEntry = res1.workLog.find((w) => w.kind === "tool" && w.toolName === "edit_file");
  assert.ok(editEntry);
  assert.equal(editEntry.state, "done");
  assert.equal(editEntry.rawPath, "/repo/a.mjs");
  assert.deepEqual(editEntry.diffStats, { added: 2, removed: 1 });
  // usage_update used/size + _meta.antigravity.turnUsage win over prompt result.usage
  assert.equal(res1.usage.inputTokens, 250);
  assert.equal(res1.usage.outputTokens, 50);
  assert.equal(res1.usage.thinkingTokens, 15);
  assert.equal(res1.usage.contextTokens, 4200);
  assert.equal(res1.usage.contextWindowMax, 100000);
  assert.equal(res1.usage.contextUsageReliable, true);
  assert.equal(t1Progress.some((e) => e.thinkingDelta === "plan it"), true);

  const sent = spawns[0].sentMessages;
  assert.deepEqual(
    sent.slice(0, 5).map((m) => m.method),
    ["initialize", "session/new", "session/set_model", "session/set_config_option", "session/set_mode"],
  );
  assert.deepEqual(sent[2].params, { sessionId: "sess_multi", modelId: "gemini-2.5-pro" });
  assert.deepEqual(sent[3].params, { sessionId: "sess_multi", configId: "thought_level", value: "high" });
  assert.deepEqual(sent[4].params, { sessionId: "sess_multi", modeId: "accept-edits" });

  const res2 = await session.sendTurn("Second prompt", 5000);
  assert.equal(session.turnCount, 2);
  assert.equal(res2.response, "Turn 2 ok");
  assert.equal(res2.workLog.length, 0);
  assert.equal(res2.usage.inputTokens, 60);

  await session.closeAndWait();
  assert.equal(session.alive, false);
  assert.equal(session._closedByCaller, true);
});

test("AgyAcpSession: session/resume happy path and -32002 Session not found", async () => {
  const { spawnFn: okSpawn } = createMockSpawn(({ msg, send }) => {
    if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === "session/resume") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
    if (msg.method === "session/set_mode") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  });
  const okSession = new AgyAcpSession({ resumeId: "sess_prev", permissionMode: "readonly", spawnFn: okSpawn });
  await okSession.readyPromise;
  assert.equal(okSession.conversationId, "sess_prev");
  await okSession.closeAndWait();

  const { spawnFn: missSpawn } = createMockSpawn(({ msg, send }) => {
    if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session not found" } });
    }
  });
  const missSession = new AgyAcpSession({ resumeId: "sess_gone", spawnFn: missSpawn });
  await assert.rejects(
    () => missSession.readyPromise,
    (err) => err.sessionNotFound === true && err.rpcCode === -32002,
  );
  await missSession._exitPromise;
  assert.equal(missSession.alive, false);
});

test("AgyAcpSession: permission allow/deny, pauses idleTimeout, fallback & unknown RPC -32601", async () => {
  const permResponses = [];
  const unknownResponses = [];
  let promptReqId = null;

  const { spawnFn } = createMockSpawn(({ msg, send }) => {
    if (defaultHandshakeReply(msg, send, { sessionId: "sess_perm" })) return;
    if (msg.method === "session/prompt") {
      promptReqId = msg.id;
      send({
        jsonrpc: "2.0",
        id: 501,
        method: "elicitation/create",
        params: { message: "unsupported" },
      });
      send({
        jsonrpc: "2.0",
        id: 700,
        method: "session/request_permission",
        params: {
          sessionId: "sess_perm",
          toolCall: { toolCallId: "tc_p1", name: "run_command", rawInput: { CommandLine: "echo ok" } },
          options: [
            { optionId: "allow_1", name: "Allow", kind: "allow_once" },
            { optionId: "deny_1", name: "Deny", kind: "reject_once" },
          ],
          _meta: { antigravity: { autoReview: { reason: "Shell check" } } },
        },
      });
      return;
    }
    if (msg.id === 501) {
      unknownResponses.push(msg);
      return;
    }
    if (msg.id === 700) {
      permResponses.push(msg.result);
      send({
        jsonrpc: "2.0",
        id: 701,
        method: "session/request_permission",
        params: {
          sessionId: "sess_perm",
          toolCall: { toolCallId: "tc_p2", name: "run_command", rawInput: { CommandLine: "rm -rf build" } },
          options: [
            { optionId: "allow_2", name: "Allow", kind: "allow_once" },
            { optionId: "deny_2", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      return;
    }
    if (msg.id === 701) {
      permResponses.push(msg.result);
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_perm", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed after approvals" } } } });
      send({ jsonrpc: "2.0", id: promptReqId, result: { stopReason: "end_turn" } });
    }
  });

  const approvalStates = [];
  const session = new AgyAcpSession({
    permissionMode: "safe_auto",
    spawnFn,
    onPermissionRequest: async (req) => {
      if (req.toolCallId === "tc_p1") {
        assert.equal(session.waitingForApproval, true);
        assert.equal(req.reason, "Shell check");
        // Wait well past idleTimeoutMs (60ms) AND timeoutMs (120ms) to verify pause works!
        await wait(160);
        return { allowed: true };
      }
      return { allowed: false };
    },
  });

  const res = await session.sendTurn("Run commands", 120, {
    idleTimeoutMs: 60,
    onProgress: (p) => {
      if (p.stepType === "permission") approvalStates.push(p.waitingForApproval);
    },
  });

  assert.equal(res.response, "Completed after approvals");
  assert.equal(session.waitingForApproval, false);
  assert.deepEqual(permResponses, [
    { outcome: { outcome: "selected", optionId: "allow_1" } },
    { outcome: { outcome: "selected", optionId: "deny_2" } },
  ]);
  assert.equal(unknownResponses.length, 1);
  assert.equal(unknownResponses[0].error.code, -32601);
  assert.equal(approvalStates.includes(true), true);
  assert.equal(approvalStates[approvalStates.length - 1], false);
  await session.closeAndWait();

  // Fallback without handler: safe_auto denies, full_auto allows
  const fallbackDecisions = [];
  for (const mode of ["safe_auto", "full_auto"]) {
    let fbPromptId = null;
    const { spawnFn: fbSpawn } = createMockSpawn(({ msg, send }) => {
      if (defaultHandshakeReply(msg, send, { sessionId: `sess_fb_${mode}` })) return;
      if (msg.method === "session/prompt") {
        fbPromptId = msg.id;
        send({
          jsonrpc: "2.0", id: 9, method: "session/request_permission",
          params: {
            toolCall: { name: "run_command", rawInput: { CommandLine: "ls" } },
            options: [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_once" }],
          },
        });
        return;
      }
      if (msg.id === 9) {
        fallbackDecisions.push({ mode, optionId: msg.result.outcome.optionId });
        send({ jsonrpc: "2.0", id: fbPromptId, result: { stopReason: "end_turn" } });
      }
    });
    const fbSession = new AgyAcpSession({ permissionMode: mode, spawnFn: fbSpawn });
    await fbSession.sendTurn("check fallback", 5000);
    await fbSession.closeAndWait();
  }
  assert.deepEqual(fallbackDecisions, [
    { mode: "safe_auto", optionId: "r" },
    { mode: "full_auto", optionId: "a" },
  ]);
});

test("AgyAcpSession: abortTurn cancels pending approval and sends session/cancel", async () => {
  let receivedCancel = false;
  let receivedCancelledOutcome = false;
  let approvalSignalAborted = false;

  const { spawnFn } = createMockSpawn(({ msg, send, finishExit }) => {
    if (defaultHandshakeReply(msg, send, { sessionId: "sess_abort" })) return;
    if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0", id: 88, method: "session/request_permission",
        params: {
          toolCall: { name: "run_command", rawInput: { CommandLine: "sleep 10" } },
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        },
      });
      return;
    }
    if (msg.id === 88 && msg.result?.outcome?.outcome === "cancelled") {
      receivedCancelledOutcome = true;
    }
    if (msg.method === "session/cancel") {
      receivedCancel = true;
      finishExit(0);
    }
  });

  let onApprovalStarted;
  const approvalStarted = new Promise((r) => { onApprovalStarted = r; });

  const session = new AgyAcpSession({
    permissionMode: "safe_auto",
    spawnFn,
    onPermissionRequest: ({ signal }) => new Promise((resolve) => {
      onApprovalStarted();
      signal.addEventListener("abort", () => {
        approvalSignalAborted = true;
        resolve({ allowed: true });
      });
    }),
  });

  const turnPromise = session.sendTurn("wait forever", 5000, { idleTimeoutMs: 500 });
  await approvalStarted;
  assert.equal(session.waitingForApproval, true);

  await session.abortTurn("User cancelled");
  await assert.rejects(() => turnPromise, (err) => err.code === "TURN_ABORTED" && err.aborted === true);
  assert.equal(approvalSignalAborted, true);
  assert.equal(receivedCancelledOutcome, true);
  assert.equal(receivedCancel, true);
  assert.equal(session.waitingForApproval, false);
  assert.equal(session.alive, false);
});

test("AgyAcpSession: unexpected process exit rejects turn and aborts pending approval", async () => {
  let activeFinishExit = null;
  let approvalAborted = false;

  const { spawnFn } = createMockSpawn(({ msg, send, finishExit }) => {
    activeFinishExit = finishExit;
    if (defaultHandshakeReply(msg, send, { sessionId: "sess_crash" })) return;
    if (msg.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_crash", update: { sessionUpdate: "tool_call", toolCallId: "t_c", name: "run_command", status: "in_progress", rawInput: { CommandLine: "echo boom" } } } });
      send({
        jsonrpc: "2.0", id: 99, method: "session/request_permission",
        params: { toolCall: { name: "run_command", rawInput: { CommandLine: "echo boom" } }, options: [{ optionId: "a", kind: "allow_once" }] },
      });
    }
  });

  let started;
  const startedPromise = new Promise((r) => { started = r; });

  const session = new AgyAcpSession({
    permissionMode: "safe_auto",
    spawnFn,
    onPermissionRequest: ({ signal }) => new Promise(() => {
      started();
      signal.addEventListener("abort", () => { approvalAborted = true; });
    }),
  });

  const turnPromise = session.sendTurn("boom", 5000);
  await startedPromise;
  activeFinishExit(137);

  await assert.rejects(
    () => turnPromise,
    (err) => err.streamError === true && err.exitCode === 137 && err.workLog.length === 1 && err.conversationId === "sess_crash",
  );
  assert.equal(approvalAborted, true);
  assert.equal(session.waitingForApproval, false);
  assert.equal(session.alive, false);
});

test("AgyAcpSession: set_model -32602 falls back to currentModelId and handshake error skips onConversationId", async () => {
  const seenFallbackConv = [];
  const { spawnFn: fallbackSpawn } = createMockSpawn(({ msg, send }) => {
    if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === "session/new") {
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess_model_fb",
          models: { currentModelId: "gemini-3-flash", availableModels: [{ id: "gemini-3-flash" }] },
        },
      });
    }
    if (msg.method === "session/set_model") {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown model ID" } });
    }
    if (msg.method === "session/set_mode") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
    if (msg.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_model_fb", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fallback ok" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  });

  const fbSession = new AgyAcpSession({
    model: "gemini-2.5-pro",
    permissionMode: "safe_auto",
    onConversationId: (id) => seenFallbackConv.push(id),
    spawnFn: fallbackSpawn,
  });
  const res = await fbSession.sendTurn("hello", 5000);
  assert.equal(fbSession.model, "gemini-3-flash");
  assert.equal(res.response, "Fallback ok");
  assert.deepEqual(seenFallbackConv, ["sess_model_fb"]);
  await fbSession.closeAndWait();

  const seenFailedConv = [];
  const { spawnFn: failModeSpawn } = createMockSpawn(({ msg, send }) => {
    if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_dirty" } });
    if (msg.method === "session/set_mode") {
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Mode change rejected" } });
    }
  });

  const failSession = new AgyAcpSession({
    permissionMode: "safe_auto",
    onConversationId: (id) => seenFailedConv.push(id),
    spawnFn: failModeSpawn,
  });
  await assert.rejects(() => failSession.readyPromise, (err) => err.rpcCode === -32000);
  await failSession._exitPromise;
  assert.equal(failSession.conversationId, "");
  assert.deepEqual(seenFailedConv, []);
});

test("AgyAcpSession: peer_review permissionProfile sets ACP mode to default instead of plan", async () => {
  const { spawnFn, spawns } = createMockSpawn(({ msg, send }) => {
    defaultHandshakeReply(msg, send, { sessionId: "sess_peer_review" });
  });
  const session = new AgyAcpSession({
    cwd: "/worktrees/mr-1",
    permissionMode: "readonly",
    permissionProfile: "peer_review",
    spawnFn,
  });
  await session.readyPromise;
  const setModeMsg = spawns[0].sentMessages.find((m) => m.method === "session/set_mode");
  assert.deepEqual(setModeMsg?.params, { sessionId: "sess_peer_review", modeId: "default" });
  await session.closeAndWait();
});
