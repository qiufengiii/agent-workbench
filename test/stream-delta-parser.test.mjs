import test from "node:test";
import assert from "node:assert/strict";

import {
  StreamDeltaAccumulator,
  extractAgyStepTextDelta,
  extractClaudeStreamDelta,
  extractCodexStreamDelta,
} from "../src/runtime/stream-delta-parser.mjs";

test("StreamDeltaAccumulator accumulates deltas, computes snapshot prefix diffs, and emits standardized onProgress payloads", () => {
  const acc = new StreamDeltaAccumulator();

  assert.equal(acc.appendTextDelta("Hello"), "Hello");
  assert.equal(acc.appendThinkingDelta("Plan step 1"), "Plan step 1");

  const p1 = acc.nextProgressPayload({
    summary: "正在生成回复...",
    stepType: "agent_response",
    state: "ACTIVE",
    conversationId: "conv-1",
    workLog: [{ id: "w1", kind: "tool" }],
  });
  assert.equal(p1.summary, "正在生成回复...");
  assert.equal(p1.conversationId, "conv-1");
  assert.equal(p1.workLog.length, 1);
  assert.equal(p1.textDelta, "Hello");
  assert.equal(p1.accumulatedText, "Hello");
  assert.equal(p1.thinkingDelta, "Plan step 1");
  assert.equal(p1.streamSeq, 1);
  assert.equal(p1.isFinalText, false);

  // Subsequent progress without new deltas emits empty deltas and monotonic streamSeq
  const p2 = acc.nextProgressPayload({ summary: "执行 read_file" });
  assert.equal(p2.textDelta, "");
  assert.equal(p2.thinkingDelta, "");
  assert.equal(p2.accumulatedText, "Hello");
  assert.equal(p2.streamSeq, 2);

  // Snapshot extending accumulated text yields ONLY the suffix delta
  assert.equal(acc.setSnapshotText("Hello, world!"), ", world!");
  // Duplicate snapshot yields empty string
  assert.equal(acc.setSnapshotText("Hello, world!"), "");
  // Shorter stale prefix snapshot yields empty string without shrinking accumulatedText
  assert.equal(acc.setSnapshotText("Hello,"), "");

  const p3 = acc.nextProgressPayload({ summary: "完成", isFinalText: true });
  assert.equal(p3.textDelta, ", world!");
  assert.equal(p3.accumulatedText, "Hello, world!");
  assert.equal(p3.streamSeq, 3);
  assert.equal(p3.isFinalText, true);
});

test("StreamDeltaAccumulator deduplicates multi-block turns with tool boundaries and per-block snapshots", () => {
  const acc = new StreamDeltaAccumulator();

  // Block 1 streamed via deltas
  assert.equal(acc.appendTextDelta("Checking "), "Checking ");
  assert.equal(acc.appendTextDelta("files."), "files.");
  // Snapshot for block 1 arrives — fully deduplicated
  assert.equal(acc.setSnapshotText("Checking files."), "");

  // Tool call happened; mark boundary before block 2
  acc.markBlockBoundary("\n\n");

  // Block 2 streamed via deltas
  assert.equal(acc.appendTextDelta("All "), "\n\nAll ");
  assert.equal(acc.appendTextDelta("fixed!\n"), "fixed!\n");

  // Final assistant snapshot for block 2 only & trimmed result.result — both deduplicated
  assert.equal(acc.setSnapshotText("All fixed!\n"), "");
  assert.equal(acc.setSnapshotText("All fixed!"), "");
  assert.equal(acc.accumulatedText, "Checking files.\n\nAll fixed!\n");

  // Independent blockId tracking (Codex exec item.updated / item.completed)
  const acc2 = new StreamDeltaAccumulator();
  assert.equal(acc2.setSnapshotText("First", { blockId: "item_1" }), "First");
  assert.equal(acc2.setSnapshotText("First line.", { blockId: "item_1" }), " line.");
  assert.equal(acc2.setSnapshotText("First line.", { blockId: "item_1" }), "");
  assert.equal(acc2.setSnapshotText("Second", { blockId: "item_2" }), "\n\nSecond");
  assert.equal(acc2.setSnapshotText("Second line.", { blockId: "item_2" }), " line.");
  assert.equal(acc2.setSnapshotText("Second line.", { blockId: "item_2" }), "");
  assert.equal(acc2.accumulatedText, "First line.\n\nSecond line.");
});

test("extractAgyStepTextDelta extracts deltas, snapshots, thinking, and ignores tool payloads", () => {
  assert.deepEqual(extractAgyStepTextDelta({ text_delta: "Hi " }), {
    textDelta: "Hi ",
    snapshotText: "",
    thinkingDelta: "",
  });

  assert.deepEqual(extractAgyStepTextDelta({ response_delta: "there" }), {
    textDelta: "there",
    snapshotText: "",
    thinkingDelta: "",
  });

  assert.deepEqual(extractAgyStepTextDelta({ content_delta: "!", thinking_delta: "ponder" }), {
    textDelta: "!",
    snapshotText: "",
    thinkingDelta: "ponder",
  });

  assert.deepEqual(
    extractAgyStepTextDelta({
      event: "step_update",
      step_update: { step_type: "agent_response", response: "Full reply" },
    }),
    {
      textDelta: "",
      snapshotText: "Full reply",
      thinkingDelta: "",
    },
  );

  assert.deepEqual(
    extractAgyStepTextDelta({ step_type: "thinking", text: "Internal reasoning" }),
    {
      textDelta: "",
      snapshotText: "",
      thinkingDelta: "Internal reasoning",
    },
  );

  assert.deepEqual(
    extractAgyStepTextDelta({ step_type: "tool", text: "should be ignored", tool_name: "read_file" }),
    {
      textDelta: "",
      snapshotText: "",
      thinkingDelta: "",
    },
  );
});

test("extractClaudeStreamDelta handles partial messages and prevents duplication across assistant/result", () => {
  const acc = new StreamDeltaAccumulator();
  const events = [
    { type: "system", subtype: "init", session_id: "claude-sess-1", model: "claude-sonnet-4-5" },
    {
      type: "stream_event",
      session_id: "claude-sess-1",
      event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step A" } },
    },
    {
      type: "stream_event",
      session_id: "claude-sess-1",
      event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello " } },
    },
    {
      type: "stream_event",
      session_id: "claude-sess-1",
      event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Claude!" } },
    },
    // Subagent event should be ignored
    {
      type: "stream_event",
      session_id: "claude-sess-1",
      parent_tool_use_id: "toolu_sub_1",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUBAGENT NOISE" } },
    },
    // Final assistant message snapshot
    {
      type: "assistant",
      session_id: "claude-sess-1",
      message: {
        id: "msg_1",
        stop_reason: "end_turn",
        content: [
          { type: "thinking", thinking: "Step A" },
          { type: "text", text: "Hello Claude!" },
        ],
      },
    },
    // Final result object
    {
      type: "result",
      subtype: "success",
      session_id: "claude-sess-1",
      result: "Hello Claude!",
    },
  ];

  const emittedTextDeltas = [];
  const emittedThinkingDeltas = [];
  let sawFinalAssistant = false;

  for (const ev of events) {
    const parsed = extractClaudeStreamDelta(ev);
    assert.equal(parsed.sessionId, "claude-sess-1");
    if (parsed.isFinalAssistant) sawFinalAssistant = true;
    const applied = acc.applyExtracted(parsed);
    if (applied.textDelta) emittedTextDeltas.push(applied.textDelta);
    if (applied.thinkingDelta) emittedThinkingDeltas.push(applied.thinkingDelta);
  }

  assert.equal(sawFinalAssistant, true);
  assert.deepEqual(emittedTextDeltas, ["Hello ", "Claude!"]);
  assert.deepEqual(emittedThinkingDeltas, ["Step A"]);
  assert.equal(acc.accumulatedText, "Hello Claude!");

  // Intermediate assistant message with tool_use must NOT set isFinalAssistant
  const midTool = extractClaudeStreamDelta({
    type: "assistant",
    session_id: "claude-sess-1",
    message: {
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "Running tool" },
        { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
      ],
    },
  });
  assert.equal(midTool.isFinalAssistant, false);
  assert.equal(midTool.snapshotText, "Running tool");
});

test("extractCodexStreamDelta handles both app-server JSON-RPC notifications and exec --json item diffs", () => {
  // 1. Codex app-server JSON-RPC stream
  const appAcc = new StreamDeltaAccumulator();
  const rpcEvents = [
    { method: "thread/started", params: { thread: { id: "thr_rpc_1" } } },
    { method: "item/reasoning/summaryTextDelta", params: { threadId: "thr_rpc_1", turnId: "t1", itemId: "r1", summaryIndex: 0, delta: "Thinking..." } },
    { method: "item/agentMessage/delta", params: { threadId: "thr_rpc_1", turnId: "t1", itemId: "m1", delta: "Code " } },
    { method: "item/agentMessage/delta", params: { threadId: "thr_rpc_1", turnId: "t1", itemId: "m1", delta: "ready." } },
    { method: "item/completed", params: { threadId: "thr_rpc_1", turnId: "t1", item: { id: "m1", type: "agentMessage", text: "Code ready." } } },
    { method: "turn/completed", params: { threadId: "thr_rpc_1", turn: { id: "t1", status: "completed", items: [] } } },
  ];

  const rpcTextChunks = [];
  let rpcCompleted = false;
  for (const ev of rpcEvents) {
    const parsed = extractCodexStreamDelta(ev);
    assert.equal(parsed.threadId, "thr_rpc_1");
    if (parsed.turnCompleted) rpcCompleted = true;
    const applied = appAcc.applyExtracted(parsed);
    if (applied.textDelta) rpcTextChunks.push(applied.textDelta);
  }
  assert.equal(rpcCompleted, true);
  assert.deepEqual(rpcTextChunks, ["Code ", "ready."]);
  assert.equal(appAcc.accumulatedText, "Code ready.");
  assert.equal(appAcc.accumulatedThinking, "Thinking...");

  // 2. Codex exec --json growing item.updated / item.completed snapshots
  const execAcc = new StreamDeltaAccumulator();
  const execEvents = [
    { type: "thread.started", thread_id: "thr_exec_1" },
    { type: "item.updated", item: { id: "msg_1", type: "agent_message", text: "Step 1" } },
    { type: "item.updated", item: { id: "msg_1", type: "agent_message", text: "Step 1 -> Step 2" } },
    { type: "item.completed", item: { id: "msg_1", type: "agent_message", text: "Step 1 -> Step 2" } },
    // Commentary must not pollute main text
    { type: "item.completed", item: { id: "msg_c", type: "agent_message", phase: "commentary", text: "Checking build..." } },
    { type: "turn.completed" },
  ];

  const execTextChunks = [];
  let execCompleted = false;
  let sawThreadId = "";
  for (const ev of execEvents) {
    const parsed = extractCodexStreamDelta(ev);
    if (parsed.threadId) sawThreadId = parsed.threadId;
    if (parsed.turnCompleted) execCompleted = true;
    const applied = execAcc.applyExtracted(parsed, { blockId: ev.item?.id || "" });
    if (applied.textDelta) execTextChunks.push(applied.textDelta);
  }
  assert.equal(sawThreadId, "thr_exec_1");
  assert.equal(execCompleted, true);
  assert.deepEqual(execTextChunks, ["Step 1", " -> Step 2"]);
  assert.equal(execAcc.accumulatedText, "Step 1 -> Step 2");
});
