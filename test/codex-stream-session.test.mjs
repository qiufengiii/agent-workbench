import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CodexStreamSession,
  buildCodexAppServerArgs,
  buildCodexExecArgs,
  sanitizeCodexSpawnEnv,
} from "../src/runtime/codex-stream-session.mjs";

function makeMockScript(t, scriptBody, name = "mock-codex.mjs") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-stream-test-"));
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, scriptBody, "utf8");
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore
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

test("buildCodexAppServerArgs, buildCodexExecArgs, and sanitizeCodexSpawnEnv preserve CODEX_HOME and strip nested pollution", () => {
  assert.deepEqual(
    buildCodexAppServerArgs({ extraArgs: ["-c", "foo=1", "--unknown-flag", "--enable", "fast"] }),
    ["app-server", "--stdio", "-c", "foo=1", "--enable", "fast"],
  );

  const execArgs = buildCodexExecArgs({
    cwd: "/tmp/repo",
    model: "gpt-5-codex",
    effort: "high",
    permissionMode: "safe_auto",
    skipGitRepoCheck: true,
  });
  assert.deepEqual(execArgs, [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-C",
    "/tmp/repo",
    "--model",
    "gpt-5-codex",
    "--sandbox",
    "workspace-write",
    "-c",
    'approval_policy="never"',
    "-c",
    'model_reasoning_effort="high"',
    "-",
  ]);

  const resumeArgs = buildCodexExecArgs({
    model: "gpt-5-codex",
    permissionMode: "full_auto",
    resumeId: "thr_99",
    skipGitRepoCheck: true,
  });
  assert.deepEqual(resumeArgs, [
    "exec",
    "resume",
    "--json",
    "--skip-git-repo-check",
    "--model",
    "gpt-5-codex",
    "--dangerously-bypass-approvals-and-sandbox",
    "thr_99",
    "-",
  ]);

  const sanitized = sanitizeCodexSpawnEnv(
    {
      PATH: "/usr/bin",
      CODEX_HOME: "/custom/.codex",
      CODEX_THREAD_ID: "dirty-thread",
      CODEX_SANDBOX_NETWORK_DISABLED: "1",
      OPENAI_API_KEY: "sk-test",
    },
    { CODEX_THREAD_ID: "explicit-ok" },
  );
  assert.equal(sanitized.CODEX_HOME, "/custom/.codex");
  assert.equal(sanitized.OPENAI_API_KEY, "sk-test");
  assert.equal(sanitized.CODEX_SANDBOX_NETWORK_DISABLED, undefined);
  assert.equal(sanitized.CODEX_THREAD_ID, "explicit-ok");
});

test("CodexStreamSession reuses single app-server process across multiple turns and threads with real-time deltas", async (t) => {
  const mockScript = `
    import readline from "node:readline";
    const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let turnSeq = 0;
    let approvalDecision = "";
    const methodsSeen = [];

    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      // Client response to server approval request
      if (msg.id === 9001 && msg.result) {
        approvalDecision = msg.result.decision || "";
        return;
      }
      if (!msg.method) return;
      methodsSeen.push(msg.method);

      if (msg.method === "initialize") {
        write({ id: msg.id, result: { userAgent: "mock-codex/1.0", codexHome: "/tmp/.codex", platformOs: "macos" } });
        return;
      }
      if (msg.method === "initialized") {
        return;
      }
      if (msg.method === "thread/start") {
        write({ method: "thread/started", params: { thread: { id: "thr_main_1", model: "gpt-5-codex" } } });
        write({ id: msg.id, result: { thread: { id: "thr_main_1" }, model: "gpt-5-codex" } });
        return;
      }
      if (msg.method === "thread/resume") {
        write({ id: msg.id, result: { thread: { id: msg.params.threadId }, model: "gpt-5-codex" } });
        return;
      }
      if (msg.method === "turn/start") {
        turnSeq += 1;
        const turnId = "turn_" + turnSeq;
        const threadId = msg.params.threadId;
        const prompt = msg.params.input?.[0]?.text || "";
        write({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
        write({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });

        if (turnSeq === 1) {
          // Test server->client approval request auto-handling
          write({ id: 9001, method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "cmd_1" } });
          write({ method: "item/reasoning/summaryTextDelta", params: { threadId, turnId, itemId: "r_1", summaryIndex: 0, delta: "Analyzing task" } });
          write({ method: "item/started", params: { threadId, turnId, startedAtMs: Date.now(), item: { id: "cmd_1", type: "commandExecution", command: "npm test", status: "inProgress" } } });
          write({ method: "item/completed", params: { threadId, turnId, completedAtMs: Date.now(), item: { id: "cmd_1", type: "commandExecution", command: "npm test", exitCode: 0, aggregatedOutput: "ok", status: "completed" } } });
          write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m_1", delta: "Hello " } });
          write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m_1", delta: prompt } });
          write({ method: "item/completed", params: { threadId, turnId, completedAtMs: Date.now(), item: { id: "m_1", type: "agentMessage", text: "Hello " + prompt } } });
          write({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { modelContextWindow: 272000, last: { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 80, reasoningOutputTokens: 20, totalTokens: 1300 }, total: { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 80, reasoningOutputTokens: 20, totalTokens: 1300 } } } });
          setTimeout(() => {
            write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
          }, 15);
        } else {
          write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m_" + turnSeq, delta: threadId + ":" + prompt + ":" + methodsSeen.join(",") + ":" + approvalDecision } });
          write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
        }
      }
    });
  `;
  const scriptPath = makeMockScript(t, mockScript);
  const spawns = [];

  const session = new CodexStreamSession({
    cwd: os.tmpdir(),
    model: "gpt-5-codex",
    permissionMode: "full_auto",
    transportMode: "auto",
    spawnFn: makeScriptSpawnFn(scriptPath, (info) => spawns.push(info)),
  });
  t.after(() => session.closeAndWait({ immediate: true }));

  await session.readyPromise;
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].args, ["app-server", "--stdio"]);
  assert.equal(session.activeTransport, "app-server");
  assert.equal(session.supportsPersistent, true);
  assert.equal(session.alive, true);

  // Turn 1: starts thread, streams deltas, deduplicates item/completed, auto-accepts approval
  const t1Deltas = [];
  let notifiedTid = "";
  const r1 = await session.sendTurn("world", 5000, {
    onConversationId: (tid) => {
      notifiedTid = tid;
    },
    onProgress: (p) => {
      if (p.textDelta) t1Deltas.push(p.textDelta);
    },
  });

  assert.equal(notifiedTid, "thr_main_1");
  assert.equal(r1.transport, "app-server");
  assert.equal(r1.conversationId, "thr_main_1");
  assert.equal(r1.response, "Hello world");
  assert.deepEqual(t1Deltas, ["Hello ", "world"]);
  assert.equal(session.turnCount, 1);
  assert.ok(r1.workLog.some((w) => w.toolName === "run_command" && w.state === "done"));
  assert.equal(r1.usage.contextWindowMax, 272000);
  assert.ok(r1.usage.inputTokens >= 1200);

  // Turn 2: reuses the SAME thread AND SAME process (no second thread/start, no second spawn!)
  const r2 = await session.sendTurn("second", 5000);
  assert.equal(spawns.length, 1);
  assert.equal(session.turnCount, 2);
  assert.ok(r2.response.startsWith("thr_main_1:second:"));
  assert.ok(r2.response.includes(":accept"), "should have auto-accepted server approval request");
  // Verify thread/start was only called once across turns 1 and 2
  const methodList = r2.response.split(":")[2].split(",");
  assert.equal(methodList.filter((m) => m === "thread/start").length, 1);
  assert.equal(methodList.filter((m) => m === "turn/start").length, 2);

  // Turn 3: switches to another threadId via thread/resume on the SAME single process!
  const r3 = await session.sendTurn("other-thread-turn", 5000, { threadId: "thr_other_2" });
  assert.equal(spawns.length, 1);
  assert.equal(session.turnCount, 3);
  assert.equal(r3.conversationId, "thr_other_2");
  assert.ok(r3.response.includes("thread/resume"));
});

test("CodexStreamSession auto-downgrades from unavailable app-server to exec --json and emits item diff textDelta", async (t) => {
  const mockScript = `
    const argv = process.argv.slice(2);
    if (argv[0] === "app-server") {
      process.stderr.write("error: unrecognized subcommand 'app-server'\\n");
      process.exit(2);
    }
    // exec --json or exec resume --json
    let prompt = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => { prompt += d; });
    process.stdin.on("end", () => {
      const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      const isResume = argv[1] === "resume";
      const tid = isResume ? argv[argv.length - 2] : "thr_exec_77";
      if (!isResume) {
        write({ type: "thread.started", thread_id: tid, model: "gpt-5" });
      }
      write({ type: "turn.started" });
      if (!isResume) {
        write({ type: "item.updated", item: { id: "msg_1", type: "agent_message", text: "Alpha" } });
        write({ type: "item.updated", item: { id: "msg_1", type: "agent_message", text: "Alpha Beta" } });
        write({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: "Alpha Beta: " + prompt } });
      } else {
        write({ type: "item.updated", item: { id: "msg_2", type: "agent_message", text: "Resumed(" + tid + "): " } });
        write({ type: "item.completed", item: { id: "msg_2", type: "agent_message", text: "Resumed(" + tid + "): " + prompt } });
      }
      write({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 40 } });
    });
  `;
  const scriptPath = makeMockScript(t, mockScript);
  const spawns = [];

  const session = new CodexStreamSession({
    cwd: os.tmpdir(),
    model: "gpt-5",
    permissionMode: "safe_auto",
    transportMode: "auto",
    spawnFn: makeScriptSpawnFn(scriptPath, (info) => spawns.push(info)),
  });
  t.after(() => session.closeAndWait({ immediate: true }));

  await session.readyPromise;
  assert.equal(session.activeTransport, "exec");
  assert.equal(session.supportsPersistent, false);
  assert.ok(session.fallbackReason.includes("unrecognized subcommand") || session.fallbackReason.includes("code=2"));

  // Turn 1 via exec --json with incremental diff deltas
  const deltas1 = [];
  const res1 = await session.sendTurn("go", 5000, {
    onProgress: (p) => {
      if (p.textDelta) deltas1.push(p.textDelta);
    },
  });
  assert.equal(res1.transport, "exec");
  assert.equal(res1.conversationId, "thr_exec_77");
  assert.equal(res1.response, "Alpha Beta: go");
  assert.deepEqual(deltas1, ["Alpha", " Beta", ": go"]);
  assert.equal(session.turnCount, 1);

  // Turn 2 automatically resumes thread via `codex exec resume --json ... thr_exec_77 -`
  const deltas2 = [];
  const res2 = await session.sendTurn("again", 5000, {
    onProgress: (p) => {
      if (p.textDelta) deltas2.push(p.textDelta);
    },
  });
  assert.equal(res2.transport, "exec");
  assert.equal(res2.response, "Resumed(thr_exec_77): again");
  assert.deepEqual(deltas2, ["Resumed(thr_exec_77): ", "again"]);
  assert.equal(spawns.at(-1).args[0], "exec");
  assert.equal(spawns.at(-1).args[1], "resume");
});

test("CodexStreamSession strict app-server mode rejects on handshake failure and exec mode supports abortTurn", async (t) => {
  // 1. Strict app-server rejects cleanly
  const badScript = `
    process.stderr.write("app-server disabled\\n");
    process.exit(1);
  `;
  const badPath = makeMockScript(t, badScript, "bad-app-server.mjs");
  const strictSession = new CodexStreamSession({
    cwd: os.tmpdir(),
    transportMode: "app-server",
    spawnFn: makeScriptSpawnFn(badPath),
  });
  await assert.rejects(() => strictSession.readyPromise, /exited unexpectedly|app-server disabled/);
  assert.equal(strictSession.alive, false);

  // 2. Direct exec mode skips app-server and handles abortTurn cleanly
  const hangExecScript = `
    process.stdin.resume();
    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr_hang" }) + "\\n");
    setInterval(() => {}, 10000);
  `;
  const hangPath = makeMockScript(t, hangExecScript, "hang-exec.mjs");
  const spawns = [];
  const execSession = new CodexStreamSession({
    cwd: os.tmpdir(),
    transportMode: "exec",
    spawnFn: makeScriptSpawnFn(hangPath, (info) => spawns.push(info)),
  });
  await execSession.readyPromise;
  assert.equal(execSession.activeTransport, "exec");
  assert.equal(spawns.length, 0);

  const turnPromise = execSession.sendTurn("wait", 30000);
  const turnReject = assert.rejects(
    () => turnPromise,
    (err) => {
      assert.equal(err.code, "TURN_ABORTED");
      assert.equal(err.aborted, true);
      return true;
    },
  );
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].args[0], "exec");
  await execSession.abortTurn("cancelled by test");
  await turnReject;
  assert.equal(execSession.alive, false);
});
