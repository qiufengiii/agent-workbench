import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PermissionGuard } from "../src/permission-guard.mjs";
import {
  DEFAULT_INTERACTIVE_APPROVAL_TIMEOUT_MS,
  cancelMemberPendingApprovals,
  cancelPendingApprovalById,
  createMemberPermissionHandler,
  evaluateInteractivePermission,
  parseCodexApprovalRequest,
  reconcilePendingApprovalsOnModeChange,
  resolveCodexApprovalPolicy,
} from "../src/runtime/permission-broker.mjs";
import {
  buildClaudeControlResponse,
  parseClaudeControlRequest,
  shouldAttachClaudePermissionPromptTool,
} from "../src/runtime/claude-permission-protocol.mjs";
import { CodexStreamSession } from "../src/runtime/codex-stream-session.mjs";
import {
  ClaudeStreamSession,
  buildClaudePersistentArgs,
  isClaudePersistentIncompatibleError,
} from "../src/runtime/claude-stream-session.mjs";
import { buildProfileKey } from "../src/runtime/session-pool-manager.mjs";
import { createClaudeSessionInstance } from "../src/runtime/provider-session-factory.mjs";
import { createPluginHost } from "../src/plugin-host.mjs";
import { detectZombieBusyReason, resetRuntimeForZombieRecovery } from "../src/collab/zombie-watchdog.mjs";

function makeMockScript(t, scriptBody, name = "mock-cli.mjs") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-broker-test-"));
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, scriptBody, "utf8");
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });
  return scriptPath;
}

function makeScriptSpawnFn(scriptPath, onSpawn = null) {
  return (bin, args, opts) => {
    onSpawn?.({ bin, args, opts });
    return spawn(process.execPath, [scriptPath, ...args], opts);
  };
}

test("evaluateInteractivePermission enforces modes, rules, read-only bypass, and workspace_command safety invariant", () => {
  assert.equal(DEFAULT_INTERACTIVE_APPROVAL_TIMEOUT_MS, 10 * 60 * 1000);
  const cwd = "/workspace/app";
  const guard = new PermissionGuard({
    globalDenyRules: ["cmd:*forbidden-cmd*"],
  });

  // Explicit deny rule always wins, even in full_auto
  const deniedByRule = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "full_auto",
    request: { toolName: "run_command", command: "echo forbidden-cmd" },
  });
  assert.equal(deniedByRule.action, "deny");
  assert.ok(deniedByRule.matchedRule);

  // full_auto allows normal and high-risk actions without prompt
  const fullAllow = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "full_auto",
    request: { toolName: "run_command", command: "rm -rf ./dist" },
  });
  assert.equal(fullAllow.action, "allow");

  // readonly allows read tools & read-only shell commands, denies writes/commands/MCP
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "readonly",
      request: { toolName: "read_file", targetPath: "src/index.mjs" },
    }).action,
    "allow",
  );
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "readonly",
      request: { toolName: "run_command", command: "git status && ls -la" },
    }).action,
    "allow",
  );
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "readonly",
      request: { toolName: "write_file", targetPath: "src/a.mjs" },
    }).action,
    "deny",
  );
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "readonly",
      request: { toolName: "run_command", command: "npm test" },
    }).action,
    "deny",
  );
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "readonly",
      request: { toolName: "call_mcp_tool" },
    }).action,
    "deny",
  );

  // safe_auto allows pure read-only operations silently
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "safe_auto",
      request: { toolName: "read_file", targetPath: "README.md" },
    }).action,
    "allow",
  );
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "safe_auto",
      request: { toolName: "run_command", command: "git log -n 3" },
    }).action,
    "allow",
  );

  // safe_auto escalates empty run_command instead of treating "" as read-only
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "safe_auto",
      request: { toolName: "run_command", command: "" },
    }).action,
    "ask",
  );

  // safe_auto keeps high-risk & outside-workspace approvals intact
  const rmRes = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "safe_auto",
    request: { toolName: "run_command", command: "rm -rf ./build" },
  });
  assert.equal(rmRes.action, "ask");
  assert.equal(rmRes.category, "rm_recursive");
  assert.equal(rmRes.riskLevel, "critical");

  const outsideRes = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "safe_auto",
    request: { toolName: "write_file", targetPath: "../../etc/hosts" },
  });
  assert.equal(outsideRes.action, "ask");
  assert.equal(outsideRes.category, "outside_workspace");

  // safe_auto asks for CLI-escalated non-read-only commands, writes, MCP, and generic tools
  const cmdAsk = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "safe_auto",
    request: { toolName: "run_command", command: "node script.mjs", reason: "CLI requires approval" },
  });
  assert.equal(cmdAsk.action, "ask");
  assert.equal(cmdAsk.category, "workspace_command");
  assert.equal(cmdAsk.riskLevel, "medium");
  assert.match(cmdAsk.reason, /CLI requires approval/);
  assert.deepEqual(cmdAsk.suggestedRule, {
    scope: "session",
    category: "workspace_command",
    toolName: "run_command",
    label: "本会话允许工作区常规命令（高危操作仍会询问）",
  });

  const cdAsk = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "safe_auto",
    request: { toolName: "run_command", command: "cd src && ls" },
  });
  assert.equal(cdAsk.action, "ask");
  assert.equal(cdAsk.category, "workspace_command");

  const writeAsk = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "safe_auto",
    request: { toolName: "edit_file", targetPath: "src/app.mjs" },
  });
  assert.equal(writeAsk.action, "ask");
  assert.equal(writeAsk.category, "workspace_write");
  assert.equal(writeAsk.riskLevel, "low");
  assert.equal(writeAsk.suggestedRule.category, "workspace_write");

  const mcpAsk = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "safe_auto",
    request: { toolName: "mcp__github__list_prs" },
  });
  assert.equal(mcpAsk.action, "ask");
  assert.equal(mcpAsk.category, "mcp_tool");
  assert.equal(mcpAsk.suggestedRule.toolName, "mcp__github__list_prs");

  const genericAsk = evaluateInteractivePermission({
    permissionGuard: guard,
    chatId: "c1",
    cwd,
    mode: "safe_auto",
    request: { toolName: "request_permissions" },
  });
  assert.equal(genericAsk.action, "ask");
  assert.equal(genericAsk.category, "cli_permission");

  // Security invariant: remembering workspace_command allows normal commands,
  // but NEVER allows writes, high-risk commands, or outside-workspace mutations.
  guard.addSessionRule("c1", "allow", cmdAsk.suggestedRule);

  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "safe_auto",
      request: { toolName: "run_command", command: "npm run build" },
    }).action,
    "allow",
  );
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "safe_auto",
      request: { toolName: "Bash", command: "python3 tool.py" },
    }).action,
    "allow",
  );
  assert.equal(
    evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "safe_auto",
      request: { toolName: "write_file", targetPath: "src/app.mjs" },
    }).action,
    "ask",
  );

  for (const [dangerousCmd, expectedCat] of [
    ["rm -rf ./dist", "rm_recursive"],
    ["git push -f origin main", "git_force_push"],
    ["sudo whoami", "privilege_escalation"],
    ["echo hi > /etc/hosts", "outside_workspace"],
  ]) {
    const directEval = guard.evaluateAction({
      chatId: "c1",
      cwd,
      mode: "safe_auto",
      toolName: "run_command",
      command: dangerousCmd,
    });
    assert.equal(directEval.decision, "ask", `direct evaluateAction must ask for ${dangerousCmd}`);
    assert.equal(directEval.matchedRule, null, `workspace_command rule must never match ${dangerousCmd}`);
    assert.equal(directEval.category, expectedCat);

    const brokerEval = evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "c1",
      cwd,
      mode: "safe_auto",
      request: { toolName: "run_command", command: dangerousCmd },
    });
    assert.equal(brokerEval.action, "ask", `broker must still ask for ${dangerousCmd}`);
    assert.equal(brokerEval.category, expectedCat);
  }
});

test("createMemberPermissionHandler, cancelMemberPendingApprovals, and reconcilePendingApprovalsOnModeChange", async () => {
  const guard = new PermissionGuard();
  const waitEvents = [];
  const cwd = "/workspace/app";
  let currentMode = "safe_auto";

  const handler = createMemberPermissionHandler({
    permissionGuard: guard,
    chatId: "chat_1",
    memberId: "mem_a",
    memberLabel: "研发A",
    memberRole: "dev",
    getMode: () => currentMode,
    getCwd: () => cwd,
    timeoutMs: 60_000,
    onWaitingChange: (waiting, payload) => waitEvents.push({ waiting, payload }),
  });

  try {
    // 1. Read-only silently allowed without waiting events
    const roRes = await handler({ toolName: "read_file", targetPath: "a.mjs" });
    assert.equal(roRes.allowed, true);
    assert.equal(waitEvents.length, 0);

    // 2. Ask -> wait -> allow_once
    const p1 = handler({ toolName: "run_command", command: "npm test" });
    assert.equal(waitEvents.length, 1);
    assert.equal(waitEvents[0].waiting, true);
    assert.equal(guard.listPending("chat_1").length, 1);
    guard.decideApproval("chat_1", waitEvents[0].payload.id, { decision: "allow_once" });
    const res1 = await p1;
    assert.equal(res1.allowed, true);
    assert.equal(res1.decision, "allow_once");
    assert.equal(waitEvents.at(-1).waiting, false);
    assert.equal(waitEvents.at(-1).payload, null);

    // 3. Abort signal cancels only the aborted single approval
    const ctrl = new AbortController();
    const pAbort = handler({ toolName: "run_command", command: "node a.mjs", signal: ctrl.signal });
    const otherPending = guard.requestApproval({ chatId: "chat_1", memberId: "mem_b", toolName: "run_command", command: "node b.mjs" }, { timeoutMs: 60_000 });
    assert.equal(guard.listPending("chat_1").length, 2);
    ctrl.abort("turn cancelled");
    const abortRes = await pAbort;
    assert.equal(abortRes.allowed, false);
    assert.equal(abortRes.cancelled, true);
    assert.equal(guard.listPending("chat_1").length, 1);
    assert.equal(guard.listPending("chat_1")[0].memberId, "mem_b");

    // 4. Pre-aborted signal returns immediately without queueing
    const preAborted = new AbortController();
    preAborted.abort("already aborted");
    const preRes = await handler({ toolName: "run_command", command: "node c.mjs", signal: preAborted.signal });
    assert.equal(preRes.allowed, false);
    assert.equal(preRes.cancelled, true);
    assert.equal(guard.listPending("chat_1").length, 1);

    // 5. cancelMemberPendingApprovals cancels only matching memberId in that chat
    const pA1 = guard.requestApproval({ chatId: "chat_1", memberId: "mem_a", command: "npm run x" }, { timeoutMs: 60_000 });
    const pA2 = guard.requestApproval({ chatId: "chat_1", memberId: "mem_a", command: "npm run y" }, { timeoutMs: 60_000 });
    const pOtherChat = guard.requestApproval({ chatId: "chat_2", memberId: "mem_a", command: "npm run z" }, { timeoutMs: 60_000 });
    assert.equal(cancelMemberPendingApprovals(guard, "chat_1", "mem_a"), 2);
    const [rA1, rA2] = await Promise.all([pA1, pA2]);
    assert.equal(rA1.allowed, false);
    assert.equal(rA2.allowed, false);
    assert.equal(guard.listPending("chat_1").length, 1); // mem_b untouched
    assert.equal(guard.listPending("chat_2").length, 1); // chat_2 untouched

    // 6. reconcilePendingApprovalsOnModeChange('full_auto') allows all pending
    const pFull = guard.requestApproval({ chatId: "chat_1", memberId: "mem_b", toolName: "run_command", command: "rm -rf tmp" }, { timeoutMs: 60_000 });
    const recFull = reconcilePendingApprovalsOnModeChange(guard, "chat_1", "full_auto");
    assert.equal(recFull.allowed, 2);
    assert.equal(recFull.denied, 0);
    assert.equal((await otherPending).allowed, true);
    assert.equal((await pFull).allowed, true);
    assert.equal(guard.listPending("chat_1").length, 0);

    // 7. reconcilePendingApprovalsOnModeChange('readonly') allows read-only and denies mutating
    const pRead = guard.requestApproval({ chatId: "chat_2", memberId: "mem_a", toolName: "read_file", targetPath: "a.md", cwd }, { timeoutMs: 60_000 });
    const pGit = guard.requestApproval({ chatId: "chat_2", memberId: "mem_a", toolName: "run_command", command: "git status", cwd }, { timeoutMs: 60_000 });
    const pWrite = guard.requestApproval({ chatId: "chat_2", memberId: "mem_a", toolName: "write_file", targetPath: "a.md", cwd }, { timeoutMs: 60_000 });
    const recRo = reconcilePendingApprovalsOnModeChange(guard, "chat_2", "readonly");
    assert.equal(recRo.allowed, 2);
    assert.equal(recRo.denied, 2);
    assert.equal((await pRead).allowed, true);
    assert.equal((await pGit).allowed, true);
    assert.equal((await pOtherChat).allowed, false);
    assert.equal((await pWrite).allowed, false);
    assert.equal(guard.listPending("chat_2").length, 0);
  } finally {
    guard.dispose();
  }
});

test("CodexStreamSession wires interactive approvalPolicy, async server requests, timer pausing, and abort cancellation", async (t) => {
  assert.equal(resolveCodexApprovalPolicy({ permissionMode: "safe_auto", onPermissionRequest: () => {} }), "on-request");
  assert.equal(resolveCodexApprovalPolicy({ permissionMode: "safe_auto", onPermissionRequest: null }), "never");
  assert.equal(resolveCodexApprovalPolicy({ permissionMode: "full_auto", onPermissionRequest: () => {} }), "never");

  const unwrapped = parseCodexApprovalRequest({
    method: "item/commandExecution/requestApproval",
    params: { command: ["bash", "-lc", "rm -rf ./tmp"], reason: "clean build" },
  });
  assert.equal(unwrapped.command, "rm -rf ./tmp");
  assert.equal(unwrapped.toolName, "run_command");

  const mockScript = `
    import readline from "node:readline";
    const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const policies = [];
    const decisions = {};
    let turnNum = 0;

    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id >= 9000 && msg.result) {
        decisions[msg.id] = msg.result;
        if (msg.id === 9001) {
          write({ id: 9002, method: "item/fileChange/requestApproval", params: { filePath: "/etc/hosts", reason: "patch host" } });
        } else if (msg.id === 9002) {
          write({ id: 9003, method: "execCommandApproval", params: { command: ["npm", "test"] } });
        } else if (msg.id === 9003) {
          write({ id: 9004, method: "applyPatchApproval", params: { fileChanges: { "src/a.mjs": { type: "update" } } } });
        } else if (msg.id === 9004) {
          write({ id: 9005, method: "item/permissions/requestApproval", params: { permissions: { fileSystem: { write: ["/tmp/x"] } }, scope: "turn" } });
        } else if (msg.id === 9005) {
          write({ method: "item/agentMessage/delta", params: { threadId: "thr_perm", turnId: "turn_1", itemId: "m1", delta: JSON.stringify({ policies, decisions }) } });
          write({ method: "turn/completed", params: { threadId: "thr_perm", turn: { id: "turn_1", status: "completed", items: [] } } });
        }
        return;
      }
      if (msg.method === "initialize") {
        write({ id: msg.id, result: { userAgent: "mock-codex/1.0" } });
      } else if (msg.method === "thread/start") {
        policies.push("start:" + msg.params.approvalPolicy);
        write({ id: msg.id, result: { thread: { id: "thr_perm" } } });
      } else if (msg.method === "thread/resume") {
        policies.push("resume:" + msg.params.approvalPolicy);
        write({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
      } else if (msg.method === "turn/start") {
        turnNum += 1;
        policies.push("turn:" + msg.params.approvalPolicy);
        write({ id: msg.id, result: { turn: { id: "turn_" + turnNum, status: "inProgress" } } });
        if (turnNum === 1) {
          write({ id: 9001, method: "item/commandExecution/requestApproval", params: { command: ["bash", "-lc", "rm -rf ./tmp"], reason: "need clean" } });
        } else {
          // Hang waiting for approval to test abortTurn
          write({ id: 9100, method: "item/commandExecution/requestApproval", params: { command: "sleep 10" } });
        }
      }
    });
  `;
  const scriptPath = makeMockScript(t, mockScript, "mock-codex-perm.mjs");
  const seenRequests = [];
  const progressEvents = [];
  const session = new CodexStreamSession({
    cwd: os.tmpdir(),
    permissionMode: "safe_auto",
    transportMode: "app-server",
    spawnFn: makeScriptSpawnFn(scriptPath),
    onPermissionRequest: async (req) => {
      seenRequests.push(req);
      // Delay longer than timeoutMs/idleTimeoutMs on first approval to prove timers are paused!
      await new Promise((r) => setTimeout(r, req.command === "rm -rf ./tmp" ? 160 : 15));
      if (req.command === "sleep 10") {
        return new Promise((resolve) => {
          req.signal.addEventListener("abort", () => resolve({ allowed: false, cancelled: true }), { once: true });
        });
      }
      const allow = req.command === "rm -rf ./tmp" || req.toolName === "request_permissions";
      return { allowed: allow, decision: allow ? "allow_once" : "deny", reason: allow ? "" : "denied in test" };
    },
  });
  t.after(() => session.closeAndWait({ immediate: true }));

  const r1 = await session.sendTurn("run", 120, {
    idleTimeoutMs: 60,
    onProgress: (p) => progressEvents.push(p),
  });
  const payload = JSON.parse(r1.response);
  assert.deepEqual(payload.policies, ["start:on-request", "turn:on-request"]);
  assert.equal(payload.decisions[9001].decision, "accept");
  assert.equal(payload.decisions[9002].decision, "decline");
  assert.equal(payload.decisions[9003].decision, "decline");
  assert.equal(payload.decisions[9004].decision, "decline");
  assert.deepEqual(payload.decisions[9005], { permissions: { fileSystem: { write: ["/tmp/x"] } }, scope: "turn" });
  assert.ok(progressEvents.some((p) => p.waitingForApproval === true));
  assert.ok(progressEvents.some((p) => p.waitingForApproval === false));
  assert.equal(seenRequests[0].command, "rm -rf ./tmp");
  assert.equal(seenRequests[1].targetPath, "/etc/hosts");
  assert.equal(seenRequests[3].targetPath, "src/a.mjs");

  // abortTurn cancels in-flight approval signal
  const t2 = session.sendTurn("hang-approval", 5000);
  const t2Reject = assert.rejects(() => t2, (err) => err.code === "TURN_ABORTED");
  await new Promise((r) => setTimeout(r, 40));
  const lastReq = seenRequests.at(-1);
  assert.equal(lastReq.command, "sleep 10");
  assert.equal(lastReq.signal.aborted, false);
  await session.abortTurn("stop now");
  await t2Reject;
  assert.equal(lastReq.signal.aborted, true);
});

test("ClaudeStreamSession and claude-permission-protocol handle --permission-prompt-tool stdio and control_request", async (t) => {
  // Arg building rules
  assert.equal(shouldAttachClaudePermissionPromptTool({ interactivePermission: true, permissionMode: "safe_auto" }), true);
  assert.equal(shouldAttachClaudePermissionPromptTool({ onPermissionRequest: () => {}, permissionMode: "readonly" }), true);
  assert.equal(shouldAttachClaudePermissionPromptTool({ interactivePermission: true, permissionMode: "full_auto" }), false);
  assert.equal(
    shouldAttachClaudePermissionPromptTool({
      interactivePermission: true,
      permissionMode: "safe_auto",
      extraArgs: ["--permission-prompt-tool", "custom"],
    }),
    false,
  );
  const args = buildClaudePersistentArgs({ permissionMode: "safe_auto", interactivePermission: true });
  const idx = args.indexOf("--permission-prompt-tool");
  assert.ok(idx >= 0 && args[idx + 1] === "stdio");
  assert.equal(isClaudePersistentIncompatibleError("error: unknown option '--permission-prompt-tool'"), true);

  // Protocol pure helpers
  const parsed = parseClaudeControlRequest({
    type: "control_request",
    request_id: "req_1",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" }, decision_reason: "needs confirm" },
  });
  assert.equal(parsed.toolName, "run_command");
  assert.equal(parsed.command, "npm test");
  assert.equal(parsed.reason, "needs confirm");
  assert.deepEqual(buildClaudeControlResponse({ requestId: "req_1", allowed: true, input: { command: "npm test" } }), {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "req_1",
      response: { behavior: "allow", updatedInput: { command: "npm test" } },
    },
  });
  assert.deepEqual(buildClaudeControlResponse({ requestId: "req_2", allowed: false, reason: "no" }), {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "req_2",
      response: { behavior: "deny", message: "no" },
    },
  });

  const mockScript = `
    import readline from "node:readline";
    const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    write({ type: "system", subtype: "init", session_id: "claude-perm-1", model: "sonnet" });
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const responses = {};
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.type === "user") {
        if (msg.message.content === "hang") {
          write({ type: "control_request", request_id: "req_hang", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "sleep 10" } } });
        } else {
          write({ type: "control_request", request_id: "req_bash", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" } } });
        }
      } else if (msg.type === "control_response") {
        const rid = msg.response.request_id;
        responses[rid] = msg.response;
        if (rid === "req_bash") {
          write({ type: "control_request", request_id: "req_write", request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/etc/hosts", content: "x" } } });
        } else if (rid === "req_write") {
          write({ type: "control_request", request_id: "req_bad", request: { subtype: "unsupported_sub" } });
        } else if (rid === "req_bad") {
          write({ type: "result", subtype: "success", session_id: "claude-perm-1", result: JSON.stringify(responses) });
        }
      }
    });
  `;
  const scriptPath = makeMockScript(t, mockScript, "mock-claude-perm.mjs");
  const spawns = [];
  const seen = [];
  const progressEvents = [];
  const session = new ClaudeStreamSession({
    cwd: os.tmpdir(),
    permissionMode: "safe_auto",
    spawnFn: makeScriptSpawnFn(scriptPath, (info) => spawns.push(info)),
    onPermissionRequest: async (req) => {
      seen.push(req);
      // Pause longer than idle/turn timeout on first call
      await new Promise((r) => setTimeout(r, req.command === "npm test" ? 160 : 15));
      if (req.command === "sleep 10") {
        return new Promise((resolve) => {
          req.signal.addEventListener("abort", () => resolve({ allowed: false, cancelled: true }), { once: true });
        });
      }
      if (req.toolName === "run_command") return { allowed: true, decision: "allow_once" };
      return { allowed: false, decision: "deny", reason: "outside blocked" };
    },
  });
  t.after(() => session.closeAndWait({ immediate: true }));

  await session.readyPromise;
  const pIdx = spawns[0].args.indexOf("--permission-prompt-tool");
  assert.ok(pIdx >= 0 && spawns[0].args[pIdx + 1] === "stdio");

  const res = await session.sendTurn("go", 120, {
    idleTimeoutMs: 60,
    onProgress: (p) => progressEvents.push(p),
  });
  const responses = JSON.parse(res.response);
  assert.deepEqual(responses.req_bash.response, { behavior: "allow", updatedInput: { command: "npm test" } });
  assert.deepEqual(responses.req_write.response, { behavior: "deny", message: "outside blocked" });
  assert.equal(responses.req_bad.subtype, "error");
  assert.equal(seen[0].toolName, "run_command");
  assert.equal(seen[1].toolName, "write_file");
  assert.equal(seen[1].targetPath, "/etc/hosts");
  assert.ok(progressEvents.some((p) => p.waitingForApproval === true));
  assert.ok(progressEvents.some((p) => p.waitingForApproval === false));

  // abortTurn aborts in-flight control_request
  const hangTurn = session.sendTurn("hang", 5000);
  const hangReject = assert.rejects(() => hangTurn, (err) => err.code === "TURN_ABORTED");
  await new Promise((r) => setTimeout(r, 40));
  const hangReq = seen.at(-1);
  assert.equal(hangReq.command, "sleep 10");
  await session.abortTurn("stop claude");
  await hangReject;
  assert.equal(hangReq.signal.aborted, true);
});

test("zombie-watchdog skips silent timeout recovery while waitingForApproval is true and resets flag on recovery", () => {
  const baseArgs = {
    rt: { busy: true, inTurn: true, depsWarming: false, preparingTurn: false, waitingForApproval: true },
    member: { status: "running" },
    isDraining: true,
    session: { alive: true, ready: true, hasPendingTurn: false },
    silentMs: 600_000,
    graceMs: 5_000,
    now: Date.now(),
  };

  // Waiting for human approval with live process -> NOT a zombie
  assert.equal(detectZombieBusyReason(baseArgs).reason, "");

  // Dead underlying process -> STILL a zombie even while waitingForApproval
  assert.ok(
    detectZombieBusyReason({
      ...baseArgs,
      session: { alive: false, ready: true, hasPendingTurn: false },
    }).reason,
  );

  // Missing drain loop -> STILL a zombie even while waitingForApproval
  assert.ok(
    detectZombieBusyReason({
      ...baseArgs,
      isDraining: false,
    }).reason,
  );

  // resetRuntimeForZombieRecovery clears waitingForApproval
  const targetRt = { waitingForApproval: true, busy: true, inTurn: true, turnSeq: 3 };
  resetRuntimeForZombieRecovery(targetRt);
  assert.equal(targetRt.waitingForApproval, false);
  assert.equal(targetRt.busy, false);
});

test("permission-broker propagates provider and prefers cancelApproval with real reason over user deny", async () => {
  const events = [];
  const guard = new PermissionGuard({ onEvent: (e) => events.push(e) });
  const cwd = "/workspace/app";
  try {
    const evaluated = evaluateInteractivePermission({
      permissionGuard: guard,
      chatId: "chat_p2",
      cwd,
      mode: "safe_auto",
      request: { provider: "  claude  ", toolName: "run_command", command: "npm test" },
    });
    assert.equal(evaluated.action, "ask");
    assert.equal(evaluated.provider, "claude");

    const waitEvents = [];
    const handler = createMemberPermissionHandler({
      permissionGuard: guard,
      chatId: "chat_p2",
      memberId: "mem_a",
      memberLabel: "研发A",
      getMode: () => "safe_auto",
      getCwd: () => cwd,
      timeoutMs: 60_000,
      onWaitingChange: (waiting, payload) => waitEvents.push({ waiting, payload }),
    });

    const otherP = guard.requestApproval(
      { chatId: "chat_p2", memberId: "mem_b", provider: "codex", toolName: "run_command", command: "node b.mjs" },
      { timeoutMs: 60_000 },
    );
    const abortCtrl = new AbortController();
    const pWait = handler({ provider: " agy ", toolName: "run_command", command: "npm run lint", signal: abortCtrl.signal });
    assert.equal(waitEvents[0].payload.provider, "agy");
    const pendingA = guard.listPending("chat_p2").find((p) => p.memberId === "mem_a");
    assert.equal(pendingA.provider, "agy");

    abortCtrl.abort("会话已切换");
    const resWait = await pWait;
    assert.equal(resWait.allowed, false);
    assert.equal(resWait.cancelled, true);
    assert.equal(resWait.reason, "会话已切换");

    // Same-chat other member remains pending
    assert.equal(guard.listPending("chat_p2").length, 1);
    assert.equal(guard.listPending("chat_p2")[0].memberId, "mem_b");

    // Verify audit recorded real cancellation reason, NOT user denial
    const audits = guard.getAuditLog("chat_p2");
    assert.equal(audits.length, 1);
    assert.equal(audits[0].decision, "cancelled");
    assert.equal(audits[0].cancelled, true);
    assert.equal(audits[0].reason, "会话已切换");
    const cancelEv = events.find((e) => e.type === "permission_cancelled" && e.reqId === pendingA.id);
    assert.ok(cancelEv);
    assert.equal(cancelEv.count, 1);

    // Fallback to decideApproval when custom stub lacks cancelApproval
    const fallbackCalls = [];
    const stubGuard = { decideApproval: (...args) => fallbackCalls.push(args) };
    assert.equal(cancelPendingApprovalById(stubGuard, "chat_s", "req_s", "stub cancel"), true);
    assert.equal(fallbackCalls.length, 1);
    assert.equal(fallbackCalls[0][2].decidedBy, "system_cancel");

    guard.decideApproval("chat_p2", otherP.reqId, { decision: "deny" });
    await otherP;
  } finally {
    guard.dispose();
  }
});

test("peer_review adapts Claude/Codex/pool profile isolation and PluginHost permissionPolicy without stalling", async (t) => {
  // 1. Profile key isolates permissionProfile so warm pool never mixes readonly and peer_review
  const roKey = buildProfileKey({ provider: "agy", cwd: "/wt", permissionMode: "readonly" });
  const prKey = buildProfileKey({ provider: "agy", cwd: "/wt", permissionMode: "readonly", permissionProfile: "peer_review" });
  assert.notEqual(roKey, prKey);
  assert.equal(JSON.parse(prKey).pp, "peer_review");

  // 2. Claude uses --permission-mode default for peer_review ONLY when stdio prompt tool is mounted
  const claudePeerArgs = buildClaudePersistentArgs({
    permissionMode: "readonly",
    permissionProfile: "peer_review",
    onPermissionRequest: () => {},
  });
  assert.equal(claudePeerArgs[claudePeerArgs.indexOf("--permission-mode") + 1], "default");
  assert.equal(claudePeerArgs[claudePeerArgs.indexOf("--permission-prompt-tool") + 1], "stdio");

  const claudePeerNoPromptArgs = buildClaudePersistentArgs({
    permissionMode: "readonly",
    permissionProfile: "peer_review",
  });
  assert.equal(claudePeerNoPromptArgs[claudePeerNoPromptArgs.indexOf("--permission-mode") + 1], "plan");

  const claudeRoArgs = buildClaudePersistentArgs({
    permissionMode: "readonly",
    onPermissionRequest: () => {},
  });
  assert.equal(claudeRoArgs[claudeRoArgs.indexOf("--permission-mode") + 1], "plan");

  // createClaudeSessionInstance forwards permissionProfile into prebuilt args
  const claudeSpawns = [];
  const claudeScript = makeMockScript(t, 'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "c_pr" })); setTimeout(() => {}, 500);', "mock-claude-pr.mjs");
  const claudeSess = createClaudeSessionInstance({
    cwd: os.tmpdir(),
    permissionMode: "readonly",
    permissionProfile: "peer_review",
    onPermissionRequest: async () => ({ allowed: false }),
    spawnFn: makeScriptSpawnFn(claudeScript, (info) => claudeSpawns.push(info)),
  });
  t.after(() => claudeSess.closeAndWait({ immediate: true }));
  await claudeSess.readyPromise;
  assert.equal(claudeSpawns[0].args[claudeSpawns[0].args.indexOf("--permission-mode") + 1], "default");
  assert.equal(claudeSpawns[0].args[claudeSpawns[0].args.indexOf("--permission-prompt-tool") + 1], "stdio");

  // 3. Codex uses on-request + workspace-write for peer_review with onPermissionRequest
  assert.equal(resolveCodexApprovalPolicy({ permissionMode: "readonly", permissionProfile: "peer_review", onPermissionRequest: () => {} }), "on-request");
  assert.equal(resolveCodexApprovalPolicy({ permissionMode: "readonly", permissionProfile: "peer_review", onPermissionRequest: null }), "never");
  const codexScript = makeMockScript(t, `
    import readline from "node:readline";
    const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const seen = [];
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") write({ id: msg.id, result: { userAgent: "mock-codex/1.0" } });
      else if (msg.method === "thread/start") {
        seen.push({ sandbox: msg.params.sandbox, approvalPolicy: msg.params.approvalPolicy });
        write({ id: msg.id, result: { thread: { id: "thr_pr" } } });
      } else if (msg.method === "turn/start") {
        seen.push({ turnApproval: msg.params.approvalPolicy });
        write({ id: msg.id, result: { turn: { id: "t1", status: "inProgress" } } });
        write({ method: "item/agentMessage/delta", params: { threadId: "thr_pr", turnId: "t1", itemId: "m1", delta: JSON.stringify(seen) } });
        write({ method: "turn/completed", params: { threadId: "thr_pr", turn: { id: "t1", status: "completed", items: [] } } });
      }
    });
  `, "mock-codex-pr.mjs");
  const codexSess = new CodexStreamSession({
    cwd: os.tmpdir(),
    permissionMode: "readonly",
    permissionProfile: "peer_review",
    transportMode: "app-server",
    onPermissionRequest: async () => ({ allowed: false }),
    spawnFn: makeScriptSpawnFn(codexScript),
  });
  t.after(() => codexSess.closeAndWait({ immediate: true }));
  const codexRes = await codexSess.sendTurn("check", 5000);
  assert.deepEqual(JSON.parse(codexRes.response), [
    { sandbox: "workspace-write", approvalPolicy: "on-request" },
    { turnApproval: "on-request" },
  ]);

  // 4. Broker forwards peer_review contract fields and never pauses waiting for human clicks
  const guard = new PermissionGuard();
  const waits = [];
  try {
    const handler = createMemberPermissionHandler({
      permissionGuard: guard,
      chatId: "chat_pr_broker",
      memberId: "mem_rev",
      memberRole: "mr_review",
      memberReviewMode: "peer_review",
      permissionProfile: "peer_review",
      protectedPaths: ["/repos/main"],
      extraReadRoots: ["/shared/skills"],
      pluginCommandPolicies: [{
        id: "stub-policy",
        evaluateCommand: ({ command }) => (String(command).startsWith("forge-cli get") ? "allow" : String(command).startsWith("forge-cli merge") ? "deny" : null),
      }],
      getMode: () => "readonly",
      getCwd: () => "/wt/mr-1",
      getAllowedRoots: () => ["/wt/mr-1"],
      onWaitingChange: (w) => waits.push(w),
    });
    assert.equal((await handler({ toolName: "run_command", command: "forge-cli get 1" })).allowed, true);
    assert.equal((await handler({ toolName: "run_command", command: "forge-cli merge 1" })).allowed, false);
    assert.equal((await handler({ toolName: "write_file", targetPath: "/repos/main/a.mjs" })).allowed, false);
    assert.equal(waits.length, 0);
  } finally {
    guard.dispose();
  }

  // 5. PluginHost.registerCollabExtension preserves permissionPolicy
  const host = createPluginHost({ rootDir: os.tmpdir(), logger: { info() {}, warn() {}, error() {} } });
  const api = host._createPluginApi("test-plugin", os.tmpdir());
  const policyObj = { id: "p1", evaluateCommand: () => "allow" };
  api.registerCollabExtension({ id: "ext-p1", permissionPolicy: policyObj });
  assert.equal(host.getCollabExtensions()[0].permissionPolicy, policyObj);
});

test("createMemberPermissionHandler re-reads dynamic getters live and ClaudeStreamSession forwards permissionProfile directly", async (t) => {
  const guard = new PermissionGuard();
  let dynAllowedRoots = ["/wt/mr-1"];
  let dynProtectedPaths = ["/repos/main"];
  let dynExtraReadRoots = ["/skills/v1"];
  let dynPolicies = [];
  let dynMode = "safe_auto";
  try {
    const handler = createMemberPermissionHandler({
      permissionGuard: guard,
      chatId: "chat_dyn",
      memberId: "mem_dyn",
      memberRole: "mr_review",
      memberReviewMode: "peer_review",
      permissionProfile: "peer_review",
      getMode: () => dynMode,
      getCwd: () => dynAllowedRoots[0],
      getAllowedRoots: () => dynAllowedRoots,
      getProtectedPaths: () => dynProtectedPaths,
      getExtraReadRoots: () => dynExtraReadRoots,
      getPluginCommandPolicies: () => dynPolicies,
    });

    // Initially safe_auto: writing inside /wt/mr-1 asks, writing inside /repos/main is hard-denied
    assert.equal((await handler({ toolName: "write_file", targetPath: "/repos/main/a.mjs" })).decision, "deny");
    // Dynamically rotate protectedPaths & allowedRoots on the SAME handler instance
    dynProtectedPaths = ["/repos/other-main"];
    dynAllowedRoots = ["/wt/mr-2"];
    dynExtraReadRoots = ["/skills/v2"];
    dynMode = "readonly";
    dynPolicies = [{
      id: "dyn-pol",
      evaluateCommand: ({ command }) => (String(command).startsWith("dyncli read") ? "allow" : null),
    }];

    assert.equal((await handler({ toolName: "write_file", targetPath: "/repos/other-main/b.mjs" })).decision, "deny");
    assert.equal((await handler({ toolName: "run_command", command: `cd /wt/mr-2 && node --test a.test.mjs` })).allowed, true);
    assert.equal((await handler({ toolName: "run_command", command: `cd /wt/mr-1 && node --test a.test.mjs` })).allowed, false);
    assert.equal((await handler({ toolName: "run_command", command: "dyncli read 1" })).allowed, true);
    assert.equal((await handler({ toolName: "read_file", targetPath: "/skills/v2/SKILL.md" })).allowed, true);
  } finally {
    guard.dispose();
  }

  // Direct ClaudeStreamSession construction forwards permissionProfile without provider-session-factory
  const claudeSpawns = [];
  const claudeScript = makeMockScript(t, 'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "c_direct_pr" })); setTimeout(() => {}, 500);', "mock-claude-direct-pr.mjs");
  const directSess = new ClaudeStreamSession({
    cwd: os.tmpdir(),
    permissionMode: "readonly",
    permissionProfile: "peer_review",
    onPermissionRequest: async () => ({ allowed: false }),
    spawnFn: makeScriptSpawnFn(claudeScript, (info) => claudeSpawns.push(info)),
  });
  t.after(() => directSess.closeAndWait({ immediate: true }));
  await directSess.readyPromise;
  assert.equal(directSess.permissionProfile, "peer_review");
  assert.equal(claudeSpawns[0].args[claudeSpawns[0].args.indexOf("--permission-mode") + 1], "default");
  assert.equal(claudeSpawns[0].args[claudeSpawns[0].args.indexOf("--permission-prompt-tool") + 1], "stdio");
});
