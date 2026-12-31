import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ClaudeStreamSession,
  buildClaudePersistentArgs,
  isClaudePersistentIncompatibleError,
} from "../src/runtime/claude-stream-session.mjs";

function makeMockBin(t, scriptBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-test-"));
  const scriptPath = path.join(dir, "mock-claude.mjs");
  fs.writeFileSync(scriptPath, scriptBody, "utf8");
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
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

test("buildClaudePersistentArgs builds full streaming flags, permission mapping, effort, resume, and addDirs", () => {
  const args = buildClaudePersistentArgs({
    model: "claude-sonnet-4-5",
    effort: "HIGH",
    permissionMode: "safe_auto",
    resumeId: "sess-prev-1",
    addDirs: ["/tmp/a", "/tmp/b", "/tmp/a"],
    extraArgs: ["--max-turns", "8"],
  });

  assert.deepEqual(args, [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--resume",
    "sess-prev-1",
    "--model",
    "claude-sonnet-4-5",
    "--effort",
    "high",
    "--permission-mode",
    "acceptEdits",
    "--add-dir",
    "/tmp/a",
    "--add-dir",
    "/tmp/b",
    "--max-turns",
    "8",
  ]);

  assert.equal(isClaudePersistentIncompatibleError("error: unknown option '--input-format'"), true);
  assert.equal(isClaudePersistentIncompatibleError("normal warning"), false);
});

test("ClaudeStreamSession keeps single process alive across multiple turns and emits deduplicated textDelta stream", async (t) => {
  const mockScript = `
    import readline from "node:readline";
    const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    write({ type: "system", subtype: "init", session_id: "claude-sess-42", model: "claude-sonnet-4-5" });
    let turn = 0;
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      turn += 1;
      const prompt = msg.message?.content || "";
      if (turn === 1) {
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "message_start", message: { id: "m1", model: "claude-sonnet-4-5", usage: { input_tokens: 1000, cache_read_input_tokens: 200 } } } });
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Inspecting " } } });
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "prompt." } } });
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Checking " } } });
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "content_block_delta", delta: { type: "text_delta", text: "now." } } });
        write({
          type: "assistant",
          session_id: "claude-sess-42",
          message: {
            id: "m1",
            model: "claude-sonnet-4-5",
            stop_reason: "tool_use",
            usage: { input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 40 },
            content: [
              { type: "thinking", thinking: "Inspecting prompt." },
              { type: "text", text: "Checking now." },
              { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "/tmp/demo.mjs" } }
            ]
          }
        });
        write({
          type: "user",
          session_id: "claude-sess-42",
          message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "file content ok" }] }
        });
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done: " } } });
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "content_block_delta", delta: { type: "text_delta", text: prompt } } });
        write({
          type: "assistant",
          session_id: "claude-sess-42",
          message: {
            id: "m2",
            model: "claude-sonnet-4-5",
            stop_reason: "end_turn",
            usage: { input_tokens: 1500, cache_read_input_tokens: 800, output_tokens: 80 },
            content: [{ type: "text", text: "Done: " + prompt }]
          }
        });
        write({
          type: "result",
          subtype: "success",
          session_id: "claude-sess-42",
          num_turns: 2,
          result: "Done: " + prompt,
          usage: { input_tokens: 2500, cache_read_input_tokens: 1000, output_tokens: 120 }
        });
      } else {
        // Turn 2 on SAME persistent process (zero cold start)
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Turn2-" } } });
        write({ type: "stream_event", session_id: "claude-sess-42", event: { type: "content_block_delta", delta: { type: "text_delta", text: prompt } } });
        write({
          type: "assistant",
          session_id: "claude-sess-42",
          message: {
            id: "m3",
            model: "claude-sonnet-4-5",
            stop_reason: "end_turn",
            usage: { input_tokens: 2000, output_tokens: 50 },
            content: [{ type: "text", text: "Turn2-" + prompt }]
          }
        });
        write({
          type: "result",
          subtype: "success",
          session_id: "claude-sess-42",
          num_turns: 1,
          result: "Turn2-" + prompt,
          usage: { input_tokens: 2000, output_tokens: 50 }
        });
      }
    });
  `;
  const scriptPath = makeMockBin(t, mockScript);
  const spawnedCalls = [];

  const session = new ClaudeStreamSession({
    bin: "claude",
    model: "claude-sonnet-4-5",
    permissionMode: "full_auto",
    cwd: os.tmpdir(),
    waitForInit: true,
    spawnFn: makeScriptSpawnFn(scriptPath, (info) => spawnedCalls.push(info)),
  });
  t.after(() => session.closeAndWait({ immediate: true }));

  await session.readyPromise;
  assert.equal(spawnedCalls.length, 1);
  assert.equal(session.ready, true);
  assert.equal(session.alive, true);
  assert.equal(session.conversationId, "claude-sess-42");
  assert.equal(session.supportsPersistent, true);

  // Turn 1
  const turn1Deltas = [];
  const turn1Payloads = [];
  let notifiedConvId = "";
  const res1 = await session.sendTurn("first-task", 5000, {
    onConversationId: (cid) => {
      notifiedConvId = cid;
    },
    onProgress: (p) => {
      turn1Payloads.push(p);
      if (p.textDelta) turn1Deltas.push(p.textDelta);
    },
  });

  assert.equal(notifiedConvId, "claude-sess-42");
  assert.equal(res1.provider, "claude");
  assert.equal(res1.response, "Done: first-task");
  assert.equal(session.turnCount, 1);
  assert.equal(session.alive, true);
  assert.equal(session.hasPendingTurn, false);
  // Deltas must have zero duplication when assistant/result snapshots arrive
  assert.deepEqual(turn1Deltas, ["Checking ", "now.", "\n\nDone: ", "first-task"]);
  assert.equal(turn1Payloads.at(-1).accumulatedText, "Checking now.\n\nDone: first-task");
  assert.equal(turn1Payloads.at(-1).isFinalText, true);
  assert.ok(res1.workLog.some((w) => w.kind === "tool" && w.toolName === "read_file" && w.state === "done"));
  assert.ok(res1.usage.totalTokens > 0);

  // Turn 2 reuses the exact same process (zero cold spawn)
  const turn2Deltas = [];
  const res2 = await session.sendTurn("second-task", 5000, {
    onProgress: (p) => {
      if (p.textDelta) turn2Deltas.push(p.textDelta);
    },
  });

  assert.equal(spawnedCalls.length, 1);
  assert.equal(session.turnCount, 2);
  assert.equal(session.alive, true);
  assert.equal(res2.response, "Turn2-second-task");
  assert.deepEqual(turn2Deltas, ["Turn2-", "second-task"]);
});

test("ClaudeStreamSession becomes ready automatically even when CLI defers system/init until first user message", async (t) => {
  const mockScript = `
    import readline from "node:readline";
    const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      write({ type: "system", subtype: "init", session_id: "deferred-init-1", model: "sonnet" });
      write({ type: "stream_event", session_id: "deferred-init-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK" } } });
      write({ type: "result", subtype: "success", session_id: "deferred-init-1", result: "OK" });
    });
  `;
  const scriptPath = makeMockBin(t, mockScript);
  const session = new ClaudeStreamSession({
    cwd: os.tmpdir(),
    initReadyDelayMs: 25,
    spawnFn: makeScriptSpawnFn(scriptPath),
  });
  t.after(() => session.closeAndWait({ immediate: true }));

  await session.readyPromise;
  assert.equal(session.ready, true);
  const res = await session.sendTurn("ping", 5000);
  assert.equal(res.response, "OK");
  assert.equal(session.conversationId, "deferred-init-1");
});

test("ClaudeStreamSession marks supportsPersistent=false with structured error when CLI rejects stream-json input", async (t) => {
  const mockScript = `
    process.stderr.write("error: unknown option '--input-format'\\n");
    process.exit(2);
  `;
  const scriptPath = makeMockBin(t, mockScript);
  const session = new ClaudeStreamSession({
    cwd: os.tmpdir(),
    initReadyDelayMs: 200,
    spawnFn: makeScriptSpawnFn(scriptPath),
  });

  await assert.rejects(
    () => session.readyPromise,
    (err) => {
      assert.equal(err.supportsPersistent, false);
      assert.equal(err.fallbackRequired, true);
      assert.equal(err.cliIncompatible, true);
      assert.equal(err.code, "CLAUDE_PERSISTENT_UNSUPPORTED");
      assert.equal(err.exitCode, 2);
      return true;
    },
  );
  assert.equal(session.supportsPersistent, false);
  assert.equal(session.persistentUnsupported, true);
  assert.equal(session.alive, false);
});

test("ClaudeStreamSession handles mid-turn crash, abortTurn, and sanitizes inherited CLAUDECODE env", async (t) => {
  // 1. Mid-turn unexpected crash
  const crashScript = `
    import readline from "node:readline";
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "crash-sess" }) + "\\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", () => {
      process.stderr.write("fatal: unexpected stream disconnect\\n");
      process.exit(137);
    });
  `;
  const crashPath = makeMockBin(t, crashScript);
  let capturedEnv = null;
  const origClaudeCode = process.env.CLAUDECODE;
  process.env.CLAUDECODE = "1";
  t.after(() => {
    if (origClaudeCode === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = origClaudeCode;
  });

  const s1 = new ClaudeStreamSession({
    cwd: os.tmpdir(),
    spawnFn: makeScriptSpawnFn(crashPath, ({ opts }) => {
      capturedEnv = opts.env;
    }),
  });
  await s1.readyPromise;
  assert.equal(capturedEnv.CLAUDECODE, undefined);

  await assert.rejects(
    () => s1.sendTurn("boom", 5000),
    (err) => {
      assert.equal(err.supportsPersistent, false);
      assert.equal(err.fallbackRequired, true);
      assert.equal(err.streamError, true);
      assert.equal(err.exitCode, 137);
      assert.equal(err.conversationId, "crash-sess");
      return true;
    },
  );
  assert.equal(s1.supportsPersistent, false);
  assert.equal(s1.alive, false);

  // 2. abortTurn terminates cleanly with TURN_ABORTED
  const hangScript = `
    import readline from "node:readline";
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "abort-sess" }) + "\\n");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", () => {
      // Intentionally hang until aborted
    });
  `;
  const hangPath = makeMockBin(t, hangScript);
  const s2 = new ClaudeStreamSession({
    cwd: os.tmpdir(),
    spawnFn: makeScriptSpawnFn(hangPath),
  });
  await s2.readyPromise;

  const turnPromise = s2.sendTurn("hang-forever", 30000);
  const turnRejection = assert.rejects(
    () => turnPromise,
    (err) => {
      assert.equal(err.code, "TURN_ABORTED");
      assert.equal(err.aborted, true);
      return true;
    },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s2.hasPendingTurn, true);
  await s2.abortTurn("user stopped");
  await turnRejection;
  assert.equal(s2.alive, false);
  assert.equal(s2.hasPendingTurn, false);
});
